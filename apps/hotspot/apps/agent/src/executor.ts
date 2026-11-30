import type { Action, Input } from "@pfo/shared";
import {
  encodeClipboardPaste, encodeKey, encodeText, encodeTouch, INJECT_TEXT_MAX, isPlainAscii, KEY, TOUCH, type ScrcpySession,
} from "./scrcpy.js";
import type { Exec } from "./telemetry.js";

/**
 * Исполнение действий, уже проверенных ActionGuard (подпись Gate, повтор, лимиты).
 * Ввод — через управляющий сокет scrcpy, если трансляция открыта (десятки мс), иначе `adb shell input` (сотни мс).
 * Каждая команда — фиксированный набор аргументов; строки из действия проходят только через regex схемы.
 */

export type Size = { w: number; h: number };
export interface ExecResult { ok: boolean; detail: string; via: "scrcpy" | "adb" | "none" }

const portrait = (s: Size) => s.h >= s.w;

/**
 * Точка из кадра оператора (или из пикселей устройства, если кадра нет) → в целевую систему координат.
 * Ориентация кадра не совпадает с целью — экран повернули после того, как оператор его увидел: тап отклоняем,
 * как это делает сам scrcpy, а не жмём в другое место.
 */
export function mapPoint(x: number, y: number, from: Size, to: Size): { x: number; y: number } | null {
  if (portrait(from) !== portrait(to)) return null;
  const px = Math.min(to.w - 1, Math.max(0, Math.round((x * to.w) / from.w)));
  const py = Math.min(to.h - 1, Math.max(0, Math.round((y * to.h) / from.h)));
  return { x: px, y: py };
}

/** `wm size`: Override важнее Physical. Ориентация — естественная (портрет у телефона). */
export function parseWmSize(out: string): Size | null {
  const pick = (label: string) => new RegExp(`${label} size:\\s*(\\d+)x(\\d+)`).exec(out);
  const m = pick("Override") ?? pick("Physical");
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

/** Строка для shell телефона: в одинарных кавычках; для `input text` пробел — это %s. */
export function shellQuoteInputText(text: string): string {
  return `'${text.replace(/ /g, "%s").replace(/'/g, `'\\''`)}'`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ExecutorDeps {
  exec: Exec;
  /** Бинарный вывод (скриншот). */
  execBuffer?: (serial: string, args: string[], timeoutMs: number) => Promise<Buffer>;
  /** Загрузить файл досье в API, привязав к действию (а через него — к инциденту). */
  uploadFile?: (actionId: string, kind: "screenshot" | "logcat", data: Buffer) => Promise<void>;
  /** Открытая трансляция этого телефона, если есть. */
  session: (serial: string) => ScrcpySession | undefined;
  /** Скачать APK с API, проверить SHA-256, вернуть путь к временному файлу. */
  fetchApk: (sha256: string) => Promise<{ path: string; cleanup: () => Promise<void> }>;
}

export class Executor {
  private chains = new Map<string, Promise<unknown>>();
  private screen = new Map<string, Size>();

  constructor(private readonly d: ExecutorDeps) {}

  /** Действия одного телефона идут строго по очереди: тап не обгонит предыдущий свайп. */
  run(action: Action, serial: string, actionId = ""): Promise<ExecResult> {
    const prev = this.chains.get(serial) ?? Promise.resolve();
    const next = prev.then(() => this.exec(action, serial, actionId)).catch((e) => ({ ok: false, detail: (e as Error).message.slice(0, 500), via: "none" as const }));
    this.chains.set(serial, next);
    void next.finally(() => { if (this.chains.get(serial) === next) this.chains.delete(serial); });
    return next;
  }

  private shell(serial: string, args: string[], timeout = 15_000) {
    return this.d.exec(serial, ["shell", ...args], timeout);
  }

  private async deviceSize(serial: string): Promise<Size> {
    const cached = this.screen.get(serial);
    if (cached) return cached;
    const s = parseWmSize(await this.shell(serial, ["wm", "size"]));
    if (!s) throw new Error("не удалось узнать размер экрана (wm size)");
    this.screen.set(serial, s);
    return s;
  }

  /** Размер экрана в текущей ориентации: если кадр альбомный, а `wm size` портретный — телефон повёрнут. */
  private async orientedDeviceSize(serial: string, like: Size): Promise<Size> {
    const s = await this.deviceSize(serial);
    return portrait(s) === portrait(like) ? s : { w: s.h, h: s.w };
  }

  private async exec(action: Action, serial: string, actionId: string): Promise<ExecResult> {
    switch (action.type) {
      case "input": return this.input(action.input, serial);
      case "reconnect": {
        await this.d.exec(serial, ["reconnect"], 15_000);
        return { ok: true, detail: "adb reconnect", via: "adb" };
      }
      case "reboot": {
        await this.d.exec(serial, ["reboot"], 30_000);
        this.screen.delete(serial);
        return { ok: true, detail: "reboot sent", via: "adb" };
      }
      case "restart_app": {
        await this.shell(serial, ["am", "force-stop", action.packageName]);
        const out = await this.shell(serial, ["monkey", "-p", action.packageName, "-c", "android.intent.category.LAUNCHER", "1"]);
        const ok = /Events injected:\s*1/.test(out);
        return { ok, detail: ok ? "restarted" : "приложение не найдено или у него нет экрана запуска", via: "adb" };
      }
      case "open_play_store_page": {
        const out = await this.shell(serial, ["am", "start", "-a", "android.intent.action.VIEW", "-d", `'market://details?id=${action.packageName}'`]);
        const ok = !/Error|Exception/.test(out);
        return { ok, detail: ok ? "страница Play открыта — установку нажимает человек" : out.trim().slice(0, 300), via: "adb" };
      }
      case "install_apk":
      case "update_apk": {
        const apk = await this.d.fetchApk(action.apkSha256);
        try {
          const args = action.type === "update_apk" ? ["install", "-r", apk.path] : ["install", apk.path];
          const out = await this.d.exec(serial, args, 300_000).catch((e: { stdout?: string; stderr?: string; message: string }) => `${e.stdout ?? ""}${e.stderr ?? ""}` || e.message);
          const ok = /^Success/m.test(out);
          return { ok, detail: ok ? "installed" : out.trim().slice(-500), via: "adb" };
        } finally {
          await apk.cleanup();
        }
      }
      case "wipe_data": {
        const out = await this.shell(serial, ["pm", "clear", action.packageName]);
        const ok = /Success/.test(out);
        return { ok, detail: ok ? "data cleared" : out.trim().slice(0, 300), via: "adb" };
      }
      case "factory_reset":
        return { ok: false, detail: "сброс к заводским через ADB без root невозможен — только вручную на телефоне", via: "none" };
      case "screenshot": {
        if (!this.d.execBuffer || !this.d.uploadFile) return { ok: false, detail: "скриншоты не настроены", via: "none" };
        const png = await this.d.execBuffer(serial, ["exec-out", "screencap", "-p"], 20_000);
        if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) return { ok: false, detail: "screencap вернул не PNG (экран заблокирован или защищён?)", via: "adb" };
        await this.d.uploadFile(actionId, "screenshot", png);
        return { ok: true, detail: `screenshot ${Math.round(png.length / 1024)} KB → досье`, via: "adb" };
      }
      case "collect_logs": {
        if (!this.d.uploadFile) return { ok: false, detail: "загрузка не настроена", via: "none" };
        // Только чтение: буфер падений и последние ошибки. Объём ограничен, хранится только в досье (30 дней).
        const crash = await this.shell(serial, ["logcat", "-b", "crash", "-d", "-t", "200"], 20_000).catch((e) => `logcat crash: ${(e as Error).message}`);
        const errors = await this.shell(serial, ["logcat", "-d", "-t", "400", "'*:E'"], 20_000).catch((e) => `logcat errors: ${(e as Error).message}`);
        const text = `=== crash buffer ===\n${crash.trim()}\n\n=== recent errors ===\n${errors.trim()}\n`;
        await this.d.uploadFile(actionId, "logcat", Buffer.from(text.slice(-512 * 1024), "utf8"));
        return { ok: true, detail: `logcat ${Math.round(text.length / 1024)} KB → досье`, via: "adb" };
      }
      case "run_script":
        return { ok: false, detail: "скрипты — волна 2", via: "none" };
    }
  }

  private async input(input: Input, serial: string): Promise<ExecResult> {
    const s = this.d.session(serial);
    if (s?.live && s.videoSize) return this.inputScrcpy(input, s, s.videoSize, serial);
    return this.inputAdb(input, serial);
  }

  private async toVideo(x: number, y: number, frame: Size | undefined, video: Size, serial: string) {
    const from = frame ?? (await this.orientedDeviceSize(serial, video));
    const p = mapPoint(x, y, from, video);
    if (!p) throw new Error("экран повернулся после того, как вы его увидели — повторите");
    return p;
  }

  private async inputScrcpy(input: Input, s: ScrcpySession, video: Size, serial: string): Promise<ExecResult> {
    const { w, h } = video;
    switch (input.kind) {
      case "tap": {
        const p = await this.toVideo(input.x, input.y, input.frame, video, serial);
        s.send(encodeTouch(TOUCH.DOWN, p.x, p.y, w, h, 1));
        s.send(encodeTouch(TOUCH.UP, p.x, p.y, w, h, 0));
        return { ok: true, detail: `tap ${p.x},${p.y} @${w}x${h}`, via: "scrcpy" };
      }
      case "swipe": {
        const a = await this.toVideo(input.x1, input.y1, input.frame, video, serial);
        const b = await this.toVideo(input.x2, input.y2, input.frame, video, serial);
        const steps = Math.max(2, Math.round(input.durationMs / 16));
        s.send(encodeTouch(TOUCH.DOWN, a.x, a.y, w, h, 1));
        for (let i = 1; i < steps; i++) {
          await sleep(input.durationMs / steps);
          const t = i / steps;
          s.send(encodeTouch(TOUCH.MOVE, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, w, h, 1));
        }
        await sleep(input.durationMs / steps);
        s.send(encodeTouch(TOUCH.UP, b.x, b.y, w, h, 0));
        return { ok: true, detail: `swipe ${a.x},${a.y}→${b.x},${b.y} ${input.durationMs}ms`, via: "scrcpy" };
      }
      case "key":
        s.send(encodeKey(KEY.DOWN, input.keycode));
        s.send(encodeKey(KEY.UP, input.keycode));
        return { ok: true, detail: `key ${input.keycode}`, via: "scrcpy" };
      case "text": {
        if (isPlainAscii(input.text)) {
          for (let i = 0; i < input.text.length; i += INJECT_TEXT_MAX) s.send(encodeText(input.text.slice(i, i + INJECT_TEXT_MAX)));
          return { ok: true, detail: `text ${input.text.length} chars`, via: "scrcpy" };
        }
        // Кириллица и прочий Unicode: раскладка scrcpy их не введёт — кладём в буфер обмена и вставляем.
        s.send(encodeClipboardPaste(input.text));
        return { ok: true, detail: `text ${input.text.length} chars via clipboard paste`, via: "scrcpy" };
      }
    }
  }

  private async inputAdb(input: Input, serial: string): Promise<ExecResult> {
    switch (input.kind) {
      case "tap": {
        const p = input.frame ? mapPoint(input.x, input.y, input.frame, await this.orientedDeviceSize(serial, input.frame)) : { x: input.x, y: input.y };
        if (!p) throw new Error("ориентация не совпала");
        await this.shell(serial, ["input", "tap", String(p.x), String(p.y)]);
        return { ok: true, detail: `tap ${p.x},${p.y} (adb)`, via: "adb" };
      }
      case "swipe": {
        const size = input.frame ? await this.orientedDeviceSize(serial, input.frame) : null;
        const a = size ? mapPoint(input.x1, input.y1, input.frame!, size) : { x: input.x1, y: input.y1 };
        const b = size ? mapPoint(input.x2, input.y2, input.frame!, size) : { x: input.x2, y: input.y2 };
        if (!a || !b) throw new Error("ориентация не совпала");
        await this.shell(serial, ["input", "swipe", String(a.x), String(a.y), String(b.x), String(b.y), String(input.durationMs)], 20_000);
        return { ok: true, detail: `swipe (adb)`, via: "adb" };
      }
      case "key":
        await this.shell(serial, ["input", "keyevent", String(input.keycode)]);
        return { ok: true, detail: `key ${input.keycode} (adb)`, via: "adb" };
      case "text":
        if (!isPlainAscii(input.text)) {
          return { ok: false, detail: "текст не латиницей вводится только при открытом экране телефона", via: "none" };
        }
        await this.shell(serial, ["input", "text", shellQuoteInputText(input.text)]);
        return { ok: true, detail: `text ${input.text.length} chars (adb)`, via: "adb" };
    }
  }
}
