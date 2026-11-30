import { createHash, randomInt } from "node:crypto";
import { Bot, GrammyError, InlineKeyboard, type Context } from "grammy";
import type pg from "pg";
import type { User } from "./auth.js";
import type { Chief } from "./chief.js";
import { activeSwitches, setSwitch, SWITCH_LABEL, SWITCHES, type Switch } from "./emergency.js";
import { appendEvent } from "./events.js";
import { decideAction } from "./gate.js";
import { getRaw, putRaw } from "./settings.js";

/**
 * Telegram-бот (M6, grammY, long polling).
 *  - Отвечает только привязанным чатам; привязка — одноразовым кодом из интерфейса (/link 123456). Чужие чаты — молчание.
 *  - Алерты строятся из журнала событий (только реальные события) и идут через очередь: нет сети — досылаются.
 *  - Подтверждение — кнопкой без кода (решение AR8). Действия, требующие TOTP (сброс, удаление данных), из Telegram недоступны.
 *  - /stop — аварийная остановка по пунктам (любой привязанный), /resume — снятие (только Owner).
 */

export const ALERT_KEYS = ["incident_high", "incident_medium", "incident_low", "approvals", "summary", "budget", "emergency", "runbooks"] as const;
type AlertKey = (typeof ALERT_KEYS)[number];
const ALERT_LABEL: Record<AlertKey, string> = {
  incident_high: "Инциденты: высокие", incident_medium: "Инциденты: средние", incident_low: "Инциденты: низкие", approvals: "Подтверждения",
  summary: "Сводки", budget: "Бюджет Шефа", emergency: "Аварийная остановка", runbooks: "Автоматика помогла",
};

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const MAX_TEXT = 3900;

interface Linked { chatId: number; alerts: Record<AlertKey, boolean>; user: User }

export interface TelegramDeps {
  db: pg.Pool;
  chief: Chief;
  /** Побочные эффекты аварийной остановки (закрыть трансляции, halt агентам) — из app.ts. */
  onEmergency: (name: Switch, active: boolean) => void;
  uiBase: string;
  apiRoot?: string;
  log: { info(o: unknown, m?: string): void; warn(o: unknown, m?: string): void; error(o: unknown, m?: string): void };
}

export class TelegramService {
  private bot?: Bot;
  private timers: NodeJS.Timeout[] = [];
  private busy = { events: false, outbox: false };
  running = false;

  constructor(private readonly d: TelegramDeps) {}

  // ---------- привязка ----------

  /** Одноразовый код на 10 минут: человек отправляет боту /link <код> — чат привязывается к нему. */
  async linkCode(u: User) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const expiresAt = new Date(Date.now() + 10 * 60_000);
    await this.d.db.query(`INSERT INTO telegram_link_code(code_hash, user_id, expires_at) VALUES ($1,$2,$3) ON CONFLICT (code_hash) DO UPDATE SET user_id=EXCLUDED.user_id, expires_at=EXCLUDED.expires_at, used_at=NULL`, [sha(code), u.id, expiresAt]);
    return { code, expiresAt };
  }

  private async linked(chatId: number): Promise<Linked | null> {
    const { rows } = await this.d.db.query(
      `SELECT t.chat_id, t.alerts, u.id, u.username, u.role FROM telegram_chat t JOIN app_user u ON u.id = t.user_id WHERE t.chat_id=$1 AND NOT u.disabled`, [chatId],
    );
    const r = rows[0];
    return r ? { chatId: Number(r.chat_id), alerts: r.alerts, user: { id: r.id, username: r.username, role: r.role } } : null;
  }

  private async tryLink(ctx: Context, code: string) {
    const chatId = ctx.chat!.id;
    const fails = await this.d.db.query(`SELECT count(*)::int n FROM event WHERE type='telegram.link_failed' AND payload->>'chat' = $1 AND ts > now() - interval '1 hour'`, [String(chatId)]);
    if (fails.rows[0].n >= 5) return; // перебор кодов — молчим
    const { rows } = await this.d.db.query(
      `UPDATE telegram_link_code SET used_at=now() WHERE code_hash=$1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`, [sha(code.trim())],
    );
    if (!rows[0]) {
      await appendEvent(this.d.db, { actor: "telegram", type: "telegram.link_failed", payload: { chat: String(chatId) }, audit: true });
      return;
    }
    const title = ctx.chat!.type === "private" ? [ctx.from?.first_name, ctx.from?.username && `@${ctx.from.username}`].filter(Boolean).join(" ") : (ctx.chat as { title?: string }).title ?? "";
    await this.d.db.query(
      `INSERT INTO telegram_chat(chat_id, user_id, title) VALUES ($1,$2,$3) ON CONFLICT (chat_id) DO UPDATE SET user_id=EXCLUDED.user_id, title=EXCLUDED.title, linked_at=now()`,
      [chatId, rows[0].user_id, title.slice(0, 100)],
    );
    await appendEvent(this.d.db, { actor: `user:${rows[0].user_id}`, type: "telegram.linked", payload: { chat: String(chatId) }, audit: true });
    await ctx.reply("Чат привязан. Команды: /status, /summary, /stop, /resume, /alerts. Или просто напишите вопрос Шефу.");
  }

  // ---------- запуск ----------

  async start(token: string) {
    await this.stop();
    const bot = new Bot(token, this.d.apiRoot ? { client: { apiRoot: this.d.apiRoot } } : undefined);
    this.bot = bot;

    bot.command("link", (ctx) => this.tryLink(ctx, ctx.match ?? ""));

    // Всё остальное — только привязанным чатам. Чужим — тишина (и запись в журнал не чаще раза в час).
    bot.use(async (ctx, next) => {
      if (!ctx.chat) return;
      const l = await this.linked(ctx.chat.id);
      if (!l) {
        const seen = await this.d.db.query(`SELECT 1 FROM event WHERE type='telegram.foreign_chat' AND payload->>'chat'=$1 AND ts > now() - interval '1 hour'`, [String(ctx.chat.id)]);
        if (!seen.rowCount) await appendEvent(this.d.db, { actor: "telegram", type: "telegram.foreign_chat", payload: { chat: String(ctx.chat.id) }, audit: true });
        return;
      }
      (ctx as Context & { linked?: Linked }).linked = l;
      await next();
    });
    const L = (ctx: Context) => (ctx as Context & { linked: Linked }).linked;

    bot.command(["start", "help"], (ctx) => ctx.reply("Команды:\n/status — состояние фермы\n/summary — последняя сводка\n/stop — аварийная остановка\n/resume — снять остановку (Owner)\n/alerts — какие уведомления присылать\nЛюбой другой текст — вопрос Шефу."));
    bot.command("status", async (ctx) => { await ctx.reply(await this.status()); });
    bot.command("summary", async (ctx) => {
      const { rows } = await this.d.db.query(`SELECT text, ts FROM advice WHERE kind='summary' ORDER BY ts DESC LIMIT 1`);
      await ctx.reply(rows[0] ? `Сводка от ${new Date(rows[0].ts).toLocaleString("ru-RU")}:\n\n${String(rows[0].text).slice(0, MAX_TEXT)}` : "Сводок ещё не было.");
    });
    bot.command("stop", async (ctx) => {
      const active = await activeSwitches(this.d.db);
      const kb = new InlineKeyboard();
      for (const s of SWITCHES) if (!active.has(s)) kb.text(`⛔ ${SWITCH_LABEL[s]}`, `em:on:${s}`).row();
      await ctx.reply("Что остановить? Снять остановку может только Owner.", { reply_markup: kb });
    });
    bot.command("resume", async (ctx) => {
      if (L(ctx).user.role !== "owner") return void (await ctx.reply("Снять аварийную остановку может только Owner."));
      const active = [...(await activeSwitches(this.d.db))];
      if (!active.length) return void (await ctx.reply("Аварийная остановка не включена."));
      const kb = new InlineKeyboard();
      for (const s of active) kb.text(`▶ ${SWITCH_LABEL[s]}`, `em:off:${s}`).row();
      await ctx.reply("Что снять?", { reply_markup: kb });
    });
    bot.command("alerts", async (ctx) => { await ctx.reply("Уведомления (нажмите, чтобы переключить):", { reply_markup: this.alertsKeyboard(L(ctx).alerts) }); });

    bot.on("callback_query:data", async (ctx) => {
      const l = L(ctx);
      const [kind, a, b] = ctx.callbackQuery.data.split(":");
      if (kind === "ap" && a && (b === "y" || b === "n")) {
        const r = await decideAction(this.d.db, a, { kind: l.user.role, id: l.user.id, userId: l.user.id }, b === "y" ? "approved" : "rejected", false);
        const note = r.ok ? (b === "y" ? `✅ Подтвердил ${l.user.username}` : `❌ Отклонил ${l.user.username}`)
          : r.reason === "totp required" ? "Это действие подтверждается только в интерфейсе с кодом TOTP." : `Не получилось: ${r.reason}`;
        await ctx.answerCallbackQuery({ text: note.slice(0, 190) });
        if (r.ok) await ctx.editMessageText(`${ctx.callbackQuery.message?.text ?? ""}\n\n${note}`.slice(0, MAX_TEXT)).catch(() => {});
        if (r.ok) await appendEvent(this.d.db, { actor: `${l.user.role}:${l.user.id}`, type: "telegram.decided", payload: { id: a, decision: b }, audit: true });
        return;
      }
      if (kind === "em" && (a === "on" || a === "off") && SWITCHES.includes(b as Switch)) {
        const r = await setSwitch(this.d.db, b as Switch, a === "on", l.user, "из Telegram");
        if (!r.ok) return void (await ctx.answerCallbackQuery({ text: r.reason }));
        if (r.changed) this.d.onEmergency(b as Switch, a === "on");
        await ctx.answerCallbackQuery({ text: a === "on" ? "Остановлено" : "Снято" });
        await ctx.editMessageText(`${a === "on" ? "⛔ Остановлено" : "▶ Снято"}: ${SWITCH_LABEL[b as Switch]} (${l.user.username})`).catch(() => {});
        return;
      }
      if (kind === "al" && ALERT_KEYS.includes(a as AlertKey)) {
        const alerts = { ...l.alerts, [a as AlertKey]: !l.alerts[a as AlertKey] };
        await this.d.db.query(`UPDATE telegram_chat SET alerts=$2 WHERE chat_id=$1`, [l.chatId, JSON.stringify(alerts)]);
        await ctx.answerCallbackQuery({ text: `${ALERT_LABEL[a as AlertKey]}: ${alerts[a as AlertKey] ? "вкл" : "выкл"}` });
        await ctx.editMessageReplyMarkup({ reply_markup: this.alertsKeyboard(alerts) }).catch(() => {});
        return;
      }
      await ctx.answerCallbackQuery();
    });

    // Вопрос Шефу обычным текстом.
    bot.on("message:text", async (ctx) => {
      const l = L(ctx);
      await ctx.replyWithChatAction("typing").catch(() => {});
      const a = await this.d.chief.chat(ctx.message.text, l.user, "telegram", `tg:${l.chatId}`);
      const refs = a.refs.filter((r) => r.kind === "incident" || r.kind === "device").slice(0, 5)
        .map((r) => `${r.token}: ${r.label} — ${this.d.uiBase}/#/${r.kind === "incident" ? "incidents" : "devices"}/${r.id}`);
      const props = a.proposals.map((p) => `• ${(p.raw as { type?: string }).type}: Gate ${p.decision === "allow" ? "разрешил" : p.decision === "needs_approval" ? "ждёт подтверждения" : `отклонил (${p.reason})`}`);
      const text = [a.text, props.length ? `\nПредложения:\n${props.join("\n")}` : "", refs.length ? `\nСсылки:\n${refs.join("\n")}` : "", a.unsupported ? "\n⚠ Без ссылок на данные — проверьте сами." : ""].join("");
      await ctx.reply(text.slice(0, MAX_TEXT));
    });

    bot.catch((e) => this.d.log.error({ err: e.error }, "telegram handler failed"));
    await bot.init();
    void bot.start({ drop_pending_updates: false, allowed_updates: ["message", "callback_query"] }).catch((e) => this.d.log.error({ err: e }, "telegram polling stopped"));
    this.running = true;

    // Курсор журнала: при первом запуске — с текущего места, старое не досылаем.
    if ((await getRaw(this.d.db, "telegram.cursor")) === null) {
      const max = await this.d.db.query(`SELECT coalesce(max(id), 0)::bigint AS id FROM event`);
      await putRaw(this.d.db, "telegram.cursor", Number(max.rows[0].id));
    }
    this.timers.push(setInterval(() => void this.tick("events"), 2_000), setInterval(() => void this.tick("outbox"), 2_000));
    this.d.log.info({ bot: bot.botInfo.username }, "telegram bot started");
  }

  async stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.running = false;
    if (this.bot) await this.bot.stop().catch(() => {});
    this.bot = undefined;
  }

  private async tick(which: "events" | "outbox") {
    if (this.busy[which]) return;
    this.busy[which] = true;
    try {
      if (which === "events") await this.pollEvents();
      else await this.flushOutbox();
    } catch (e) {
      this.d.log.error({ err: e }, `telegram ${which} failed`);
    } finally {
      this.busy[which] = false;
    }
  }

  private alertsKeyboard(alerts: Record<AlertKey, boolean>) {
    const kb = new InlineKeyboard();
    for (const k of ALERT_KEYS) kb.text(`${alerts[k] ? "✅" : "⬜"} ${ALERT_LABEL[k]}`, `al:${k}`).row();
    return kb;
  }

  async status(): Promise<string> {
    const db = this.d.db;
    const states = await db.query(`SELECT state, count(*)::int n FROM device WHERE state <> 'retired' GROUP BY state ORDER BY state`);
    const inc = await db.query(`SELECT title, severity FROM incident WHERE status='open' ORDER BY last_seen DESC LIMIT 5`);
    const incN = await db.query(`SELECT count(*)::int n FROM incident WHERE status='open'`);
    const waiting = await db.query(`SELECT count(*)::int n FROM action WHERE status='awaiting_approval'`);
    const stop = [...(await activeSwitches(db))];
    return [
      `Телефоны: ${states.rows.map((r) => `${r.state} ${r.n}`).join(", ") || "нет"}`,
      `Открытых инцидентов: ${incN.rows[0].n}${inc.rows.length ? `\n${inc.rows.map((r) => `• [${r.severity}] ${r.title}`).join("\n")}` : ""}`,
      `Ждут подтверждения: ${waiting.rows[0].n}`,
      stop.length ? `⛔ Аварийная остановка: ${stop.map((s) => SWITCH_LABEL[s]).join(", ")}` : "",
    ].filter(Boolean).join("\n");
  }

  // ---------- алерты из журнала ----------

  async enqueue(chatId: number, kind: string, text: string, buttons?: { text: string; data: string }[][]) {
    await this.d.db.query(`INSERT INTO telegram_outbox(chat_id, kind, text, buttons) VALUES ($1,$2,$3,$4)`, [chatId, kind, text.slice(0, MAX_TEXT), buttons ? JSON.stringify(buttons) : null]);
  }

  private async broadcast(key: AlertKey, kind: string, text: string, buttons?: { text: string; data: string }[][]) {
    const { rows } = await this.d.db.query(`SELECT chat_id FROM telegram_chat t JOIN app_user u ON u.id=t.user_id WHERE NOT u.disabled AND (t.alerts->>$1)::boolean`, [key]);
    for (const r of rows) await this.enqueue(Number(r.chat_id), kind, text, buttons);
  }

  async pollEvents() {
    const cursor = Number((await getRaw(this.d.db, "telegram.cursor")) ?? 0);
    const { rows } = await this.d.db.query(
      `SELECT id, type, payload FROM event WHERE id > $1 AND type IN ('incident.opened','incident.resolved','gate.needs_approval','chief.summary','budget.alert','budget.stop','emergency.activated','emergency.released','runbook.succeeded') ORDER BY id LIMIT 100`,
      [cursor],
    );
    const last = (await this.d.db.query(`SELECT coalesce(max(id),0)::bigint AS id FROM event WHERE id > $1`, [cursor])).rows[0].id;
    for (const e of rows) await this.alert(e.type, e.payload);
    if (Number(last) > cursor) await putRaw(this.d.db, "telegram.cursor", Number(last));
  }

  private async alert(type: string, p: Record<string, any>) {
    const ui = this.d.uiBase;
    switch (type) {
      case "incident.opened": {
        const icon = { high: "🔴", medium: "🟠", low: "⚪" }[p.severity as string] ?? "•";
        return this.broadcast(`incident_${p.severity}` as AlertKey, "incident", `${icon} Инцидент: ${p.title}\n${ui}/#/incidents/${p.id}`);
      }
      case "incident.resolved": {
        const inc = (await this.d.db.query(`SELECT severity, title FROM incident WHERE id=$1`, [p.id])).rows[0];
        if (!inc || inc.severity === "low") return;
        return this.broadcast(`incident_${inc.severity}` as AlertKey, "incident", `✅ Закрыт: ${inc.title}\n${p.resolution ?? ""}`);
      }
      case "gate.needs_approval": {
        const a = (await this.d.db.query(
          `SELECT a.id, a.type, a.actor, a.requires_totp, a.params, a.status, array_agg(coalesce(d.name, d.serial)) AS devices
             FROM action a LEFT JOIN device d ON d.id = ANY(a.device_ids) WHERE a.id=$1 GROUP BY a.id`, [p.id],
        )).rows[0];
        if (!a || a.status !== "awaiting_approval") return;
        const apk = a.params?.apkSha256 ? (await this.d.db.query(`SELECT package, version_name FROM apk WHERE sha256=$1`, [a.params.apkSha256])).rows[0] : null;
        const text = `🟡 Нужно подтверждение: ${a.type}\nУстройства: ${a.devices.filter(Boolean).join(", ")}${apk ? `\nAPK: ${apk.package} ${apk.version_name ?? ""}` : ""}\nЗапросил: ${a.actor}`;
        if (a.requires_totp) return this.broadcast("approvals", "approval", `${text}\n\nПодтверждается только в интерфейсе с кодом TOTP: ${ui}/#/approvals`);
        return this.broadcast("approvals", "approval", text, [[{ text: "✅ Подтвердить", data: `ap:${a.id}:y` }, { text: "❌ Отклонить", data: `ap:${a.id}:n` }]]);
      }
      case "chief.summary": {
        const adv = (await this.d.db.query(`SELECT text FROM advice WHERE id=$1`, [p.adviceId])).rows[0];
        if (adv) return this.broadcast("summary", "summary", `📋 ${p.period === "week" ? "Недельный отчёт" : "Сводка"}\n\n${adv.text}`);
        return;
      }
      case "budget.alert":
        return this.broadcast("budget", "budget", `💸 Шеф потратил ${p.percent}% бюджета месяца ($${p.spentUsd} из $${p.budgetUsd}).`);
      case "budget.stop":
        return this.broadcast("budget", "budget", `⛔ Бюджет Шефа на месяц исчерпан ($${p.spentUsd} из $${p.budgetUsd}). Шеф выключен до следующего месяца или увеличения бюджета; правила и runbook-и работают.`);
      case "emergency.activated":
        return this.broadcast("emergency", "emergency", `⛔ Аварийная остановка: ${p.label}${p.reason ? ` («${p.reason}»)` : ""}`);
      case "emergency.released":
        return this.broadcast("emergency", "emergency", `▶ Аварийная остановка снята: ${p.label}`);
      case "runbook.succeeded":
        return this.broadcast("runbooks", "runbook", `🔧 ${p.device}: ${p.note}`);
    }
  }

  // ---------- очередь отправки ----------

  async flushOutbox() {
    if (!this.bot) return;
    const { rows } = await this.d.db.query(
      `SELECT id, chat_id, text, buttons, attempts, created_at FROM telegram_outbox WHERE sent_at IS NULL AND failed_at IS NULL AND next_try_at <= now() ORDER BY id LIMIT 20`,
    );
    for (const m of rows) {
      try {
        const kb = m.buttons ? InlineKeyboard.from((m.buttons as { text: string; data: string }[][]).map((row) => row.map((b) => InlineKeyboard.text(b.text, b.data)))) : undefined;
        await this.bot.api.sendMessage(Number(m.chat_id), m.text, kb ? { reply_markup: kb } : {});
        await this.d.db.query(`UPDATE telegram_outbox SET sent_at=now(), attempts=attempts+1 WHERE id=$1`, [m.id]);
      } catch (e) {
        const ge = e instanceof GrammyError ? e : null;
        const retryAfter = ge?.parameters?.retry_after;
        const fatal = ge && (ge.error_code === 403 || ge.error_code === 400);
        const old = Date.now() - new Date(m.created_at).getTime() > 24 * 3600_000;
        await this.d.db.query(
          `UPDATE telegram_outbox SET attempts=attempts+1, last_error=$2,
                  failed_at = CASE WHEN $3 THEN now() ELSE NULL END,
                  next_try_at = now() + make_interval(secs => $4) WHERE id=$1`,
          [m.id, (e as Error).message.slice(0, 300), Boolean(fatal || old), retryAfter ?? Math.min(300, 5 * 2 ** Math.min(m.attempts, 6))],
        );
        if (!ge) break; // сеть недоступна — остальное подождёт следующего такта
      }
    }
  }
}
