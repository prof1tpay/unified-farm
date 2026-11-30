import http from "node:http";

/** Фейковый OpenAI-совместимый провайдер: записывает запросы, отвечает по сценарию. */
export function fakeLlm() {
  const calls: { url: string; key: string; body: any }[] = [];
  let script: (call: { url: string; key: string; body: any }) => { status: number; content?: string; usage?: { prompt_tokens: number; completion_tokens: number } } =
    () => ({ status: 200, content: JSON.stringify({ answer: "не знаю: нет данных", citations: [], proposals: [] }) });
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const call = { url: String(url), key: String((init.headers as Record<string, string>).authorization ?? "").replace("Bearer ", ""), body: JSON.parse(String(init.body)) };
    calls.push(call);
    const r = script(call);
    if (r.status !== 200) return new Response(JSON.stringify({ error: { message: "fake error" } }), { status: r.status });
    return new Response(JSON.stringify({ choices: [{ message: { content: r.content } }], usage: r.usage ?? { prompt_tokens: 3000, completion_tokens: 300 } }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetch: fetchImpl, respond: (f: typeof script) => { script = f; } };
}

/** Фейковый Telegram Bot API: getUpdates отдаёт подложенные обновления, sendMessage и прочее записываются. */
export function fakeTelegram() {
  const sent: { method: string; body: any }[] = [];
  const updates: any[] = [];
  let nextUpdate = 1;
  let nextMessage = 100;
  let failRule: { match: (body: any) => boolean; n: number } | null = null;
  const waiters: (() => void)[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const method = req.url!.split("/").pop()!;
    const ok = (result: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, result })); };
    if (method === "getMe") return ok({ id: 1, is_bot: true, first_name: "PFO", username: "pfo_test_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false });
    if (method === "getUpdates") {
      const offset = body.offset ?? 0;
      const pick = () => updates.filter((u) => u.update_id >= offset);
      if (!pick().length) await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 300); });
      return ok(pick());
    }
    sent.push({ method, body });
    if (method === "sendMessage") {
      if (failRule && failRule.n > 0 && failRule.match(body)) { failRule.n--; res.statusCode = 502; res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ ok: false, error_code: 502, description: "Bad Gateway" })); }
      return ok({ message_id: nextMessage++, date: Math.floor(Date.now() / 1000), chat: { id: body.chat_id, type: "private" }, text: body.text });
    }
    if (method.startsWith("editMessage")) return ok({ message_id: body.message_id ?? 1, date: 0, chat: { id: body.chat_id ?? 0, type: "private" }, text: body.text ?? "" });
    return ok(true);
  });
  const push = (u: any) => { updates.push({ update_id: nextUpdate++, ...u }); waiters.splice(0).forEach((w) => w()); };
  const from = (chatId: number) => ({ id: chatId, is_bot: false, first_name: `User${chatId}` });
  return {
    sent, server,
    listen: () => new Promise<string>((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(server.address() as { port: number }).port}`))),
    text: (chatId: number, text: string) => push({
      message: {
        message_id: nextMessage++, date: Math.floor(Date.now() / 1000), chat: { id: chatId, type: "private", first_name: `User${chatId}` }, from: from(chatId), text,
        ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } : {}),
      },
    }),
    click: (chatId: number, data: string, text = "card") => push({
      callback_query: { id: String(nextMessage++), from: from(chatId), chat_instance: "x", data, message: { message_id: 7, date: 0, chat: { id: chatId, type: "private" }, text } },
    }),
    /** Telegram «лежит» для сообщений, подходящих под условие: n раз отвечает 502. */
    failSends: (match: (body: any) => boolean, n: number) => { failRule = { match, n }; },
    /** Ответы на нажатия кнопок (у answerCallbackQuery нет chat_id). */
    answers: () => sent.filter((s) => s.method === "answerCallbackQuery").map((s) => String(s.body.text ?? "")),
    to: (chatId: number, method = "sendMessage") => sent.filter((s) => s.method === method && Number(s.body.chat_id) === chatId),
    /** Ждать, пока условие станет истинным. Условие может быть асинхронным — его результат дожидается. */
    async until<T>(f: () => T | undefined | false | Promise<T | undefined | false | null | number>, ms = 8000): Promise<T> {
      const end = Date.now() + ms;
      for (;;) {
        const v = await f();
        if (v) return v as T;
        if (Date.now() > end) throw new Error(`timeout; sent: ${JSON.stringify(sent.slice(-5))}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    },
  };
}
