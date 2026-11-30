import { randomUUID } from "node:crypto";
import type pg from "pg";
import { activeSwitches } from "./emergency.js";
import { appendEvent } from "./events.js";
import { getSetting, type LlmSettings } from "./settings.js";
import { Vault } from "./vault.js";

/**
 * Model Router (Blueprint D): основной ключ → резервный ключ → второй провайдер → «Шеф недоступен».
 * Резервный ключ считается в тот же бюджет: он для отказоустойчивости, а не для обхода лимита.
 * Бюджет: счётчик токенов и стоимости каждого вызова (llm_call), алерт на 80%, hard stop на 100%.
 */

export interface Message { role: "system" | "user" | "assistant"; content: string }
export type Tier = "fast" | "pro";

export class ChiefUnavailable extends Error {
  constructor(public readonly why: "budget" | "stopped" | "providers" | "no_keys" | "too_large", message: string) { super(message); }
}

export interface Completion { text: string; model: string; provider: string; costUsd: number; callId: string; promptTokens: number; completionTokens: number }

type Fetch = typeof fetch;

/** Грубая оценка токенов (≈ 3 символа на токен для смеси кириллицы и цифр) — для лимита до отправки. */
export const estimateTokens = (messages: Message[]) => Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 3);

export async function monthSpendUsd(db: pg.Pool): Promise<number> {
  const { rows } = await db.query(`SELECT coalesce(sum(cost_usd), 0)::float AS s FROM llm_call WHERE ts >= date_trunc('month', now())`);
  return rows[0].s;
}

/** Ключ API из хранилища (системный секрет). Значение нигде не логируется и не возвращается в API. */
export async function readSystemSecret(db: pg.Pool, vault: Vault, ownerId: string): Promise<string | null> {
  const { rows } = await db.query(`SELECT id, owner_type, owner_id, kind, ciphertext, nonce FROM secret WHERE owner_type='system' AND owner_id=$1 ORDER BY updated_at DESC LIMIT 1`, [ownerId]);
  const s = rows[0];
  if (!s) return null;
  return vault.open(s.ciphertext, s.nonce, Vault.aad({ id: s.id, ownerType: s.owner_type, ownerId: s.owner_id, kind: s.kind }));
}

export class ModelRouter {
  /** Сколько запросов к модели идёт прямо сейчас — источник состояния «думает» у сферы (только реальные вызовы). */
  inFlight = 0;

  constructor(private readonly db: pg.Pool, private readonly vault: Vault | undefined, private readonly http: Fetch = fetch) {}

  async status(): Promise<{ available: boolean; reason?: string; spentUsd: number; budgetUsd: number }> {
    const cfg = await getSetting(this.db, "llm");
    const spent = await monthSpendUsd(this.db);
    const sw = await activeSwitches(this.db);
    if (sw.has("all") || sw.has("ai")) return { available: false, reason: "аварийная остановка: AI", spentUsd: spent, budgetUsd: cfg.monthlyBudgetUsd };
    if (spent >= cfg.monthlyBudgetUsd) return { available: false, reason: "бюджет месяца исчерпан", spentUsd: spent, budgetUsd: cfg.monthlyBudgetUsd };
    if (!this.vault) return { available: false, reason: "хранилище не настроено", spentUsd: spent, budgetUsd: cfg.monthlyBudgetUsd };
    const keys = await this.db.query(`SELECT 1 FROM secret WHERE owner_type='system' AND owner_id = ANY($1) LIMIT 1`, [cfg.providers.flatMap((p) => p.keys)]);
    if (!keys.rowCount) return { available: false, reason: "не задан ни один ключ LLM (Настройки)", spentUsd: spent, budgetUsd: cfg.monthlyBudgetUsd };
    return { available: true, spentUsd: spent, budgetUsd: cfg.monthlyBudgetUsd };
  }

  async complete(task: string, tier: Tier, messages: Message[]): Promise<Completion> {
    this.inFlight++;
    try {
      return await this.run(task, tier, messages);
    } finally {
      this.inFlight--;
    }
  }

  private async run(task: string, tier: Tier, messages: Message[]): Promise<Completion> {
    const cfg = await getSetting(this.db, "llm");
    const sw = await activeSwitches(this.db);
    if (sw.has("all") || sw.has("ai")) throw new ChiefUnavailable("stopped", "аварийная остановка: AI");
    if (!this.vault) throw new ChiefUnavailable("no_keys", "хранилище не настроено");
    const spent = await monthSpendUsd(this.db);
    if (spent >= cfg.monthlyBudgetUsd) {
      await this.budgetEvent("budget.stop", spent, cfg);
      throw new ChiefUnavailable("budget", `бюджет месяца исчерпан ($${spent.toFixed(2)} из $${cfg.monthlyBudgetUsd})`);
    }
    if (estimateTokens(messages) > cfg.maxInputTokens) throw new ChiefUnavailable("too_large", "запрос больше лимита токенов на один вызов");

    const errors: string[] = [];
    let anyKey = false;
    for (const p of cfg.providers) {
      const model = p.models[tier];
      for (const keyName of p.keys) {
        const key = await readSystemSecret(this.db, this.vault, keyName);
        if (!key) continue;
        anyKey = true;
        const started = Date.now();
        try {
          const res = await this.http(`${p.baseUrl.replace(/\/$/, "")}/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
            body: JSON.stringify({ model, messages, max_tokens: cfg.maxOutputTokens, temperature: 0.2, response_format: { type: "json_object" } }),
            signal: AbortSignal.timeout(cfg.timeoutMs),
          });
          if (!res.ok) {
            const err = `${p.name}/${keyName}: HTTP ${res.status}`;
            await this.ledger({ task, provider: p.name, model, keyName, status: "failed", error: err, latency: Date.now() - started });
            errors.push(err);
            if (res.status === 400) throw new ChiefUnavailable("providers", `провайдер отклонил запрос: ${err}`); // наша ошибка — другие ключи не помогут
            continue; // 401/403/402/429/5xx — следующий ключ или провайдер
          }
          const body = (await res.json()) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
          const text = body.choices?.[0]?.message?.content ?? "";
          const pt = body.usage?.prompt_tokens ?? estimateTokens(messages);
          const ct = body.usage?.completion_tokens ?? Math.ceil(text.length / 3);
          const price = p.prices[model] ?? { in: 0, out: 0 };
          const cost = (pt * price.in + ct * price.out) / 1_000_000;
          const callId = await this.ledger({ task, provider: p.name, model, keyName, status: "ok", pt, ct, cost, latency: Date.now() - started });
          await appendEvent(this.db, { actor: "chief", type: "chief.called", payload: { task, provider: p.name, model, tokensIn: pt, tokensOut: ct, costUsd: Number(cost.toFixed(6)), ms: Date.now() - started, fallback: errors.length > 0 } });
          const after = spent + cost;
          if (after >= cfg.monthlyBudgetUsd * 0.8) await this.budgetEvent(after >= cfg.monthlyBudgetUsd ? "budget.stop" : "budget.alert", after, cfg);
          return { text, model, provider: p.name, costUsd: cost, callId, promptTokens: pt, completionTokens: ct };
        } catch (e) {
          if (e instanceof ChiefUnavailable) throw e;
          const err = `${p.name}/${keyName}: ${(e as Error).name === "TimeoutError" ? "timeout" : (e as Error).message}`;
          await this.ledger({ task, provider: p.name, model, keyName, status: "failed", error: err, latency: Date.now() - started });
          errors.push(err);
        }
      }
    }
    if (!anyKey) throw new ChiefUnavailable("no_keys", "не задан ни один ключ LLM (Настройки)");
    await appendEvent(this.db, { actor: "chief", type: "chief.unavailable", payload: { task, errors } });
    throw new ChiefUnavailable("providers", `все провайдеры недоступны: ${errors.join("; ")}`);
  }

  private async ledger(c: { task: string; provider: string; model: string; keyName: string; status: "ok" | "failed"; pt?: number; ct?: number; cost?: number; latency: number; error?: string }) {
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO llm_call(id, task, provider, model, key_name, prompt_tokens, completion_tokens, cost_usd, latency_ms, status, error) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, c.task, c.provider, c.model, c.keyName, c.pt ?? 0, c.ct ?? 0, c.cost ?? 0, c.latency, c.status, c.error?.slice(0, 300) ?? null],
    );
    return id;
  }

  /** Алерт 80% и стоп 100% — по одному разу в месяц. */
  private async budgetEvent(type: "budget.alert" | "budget.stop", spent: number, cfg: LlmSettings) {
    const seen = await this.db.query(`SELECT 1 FROM event WHERE type=$1 AND ts >= date_trunc('month', now()) LIMIT 1`, [type]);
    if (seen.rowCount) return;
    await appendEvent(this.db, {
      actor: "system", type,
      payload: { spentUsd: Number(spent.toFixed(4)), budgetUsd: cfg.monthlyBudgetUsd, percent: Math.round((spent / cfg.monthlyBudgetUsd) * 100) },
      audit: true,
    });
  }
}
