import { createHash } from "node:crypto";

const severity = {
  prompt: "Return only JSON with key severity. Use incident if failed is positive, else delayed if overdue is positive, else unverified if unknown is positive, else healthy.",
  answer: ({ failed, overdue, unknown }) =>
    ({ severity: failed ? "incident" : overdue ? "delayed" : unknown ? "unverified" : "healthy" }),
};
const investigate = {
  prompt: "Return only JSON with key investigate. Use failures if failed is positive and at least overdue. Else use schedule if overdue is positive. Else use evidence if unknown is positive. Else use none.",
  answer: ({ failed, overdue, unknown }) =>
    ({ investigate: failed && failed >= overdue ? "failures" : overdue ? "schedule" : unknown ? "evidence" : "none" }),
};
const qwen = {
  switches: ["LOCAL_JOBS"], hostEnv: "LOCAL_JOBS_HOST", slotContext: 32768, reasoning: false, timeout: 170000,
  maxReply: 65536, refusals: null, emptyTools: false,
  settings: { max_tokens: 256, chat_template_kwargs: { enable_thinking: false } },
};
const freeze = o => {
  for (const v of Object.values(o)) if (typeof v === "object" && v) freeze(v);
  return Object.freeze(o);
};

// One row per device. No prototype, so an unknown device has no row and is refused.
// slotContext null: that server has no /slots; a busy or absent one answers with an error instead.
// Lock, every row: a complete 200 that parses as JSON releases it, whatever the answer. A complete 200 that is not JSON keeps it.
// refusals: errors after which the server is done with the request, or never got it (CONNECT_TIMEOUT), so the lock is
// released too. Any other error, a timeout, and a cut-off, dropped or oversized reply keep it. With null, every error does.
// emptyTools true: an empty tool_calls list counts as none.
// reasoning true: thinking may come back beside the answer; it is dropped, never returned or logged.
export const routes = freeze({
  __proto__: null,
  fxq4: { model: "Qwen4-35B-A3B", port: 8081, ...severity, ...qwen },
  fxq36: { model: "Qwen3.6-35B-A3B", port: 8082, ...investigate, ...qwen },
  fxds: {
    model: "DeepSeek-V4.1-Flash-1214", port: 8083, ...severity,
    switches: ["LOCAL_JOBS", "LOCAL_JOBS_DS"], hostEnv: "LOCAL_JOBS_DS_HOST", slotContext: null, reasoning: true,
    timeout: 660000, maxReply: 262144, emptyTools: true,
    refusals: ["ECONNREFUSED", "CONNECT_TIMEOUT", 400, 404, 411, 413, 429, 502, 503, 504],
    settings: { max_tokens: 16384 },
  },
});

// "[" covers a client context marker, as in "fxq4[1m]", which later steps would strip.
export const reserved = model => typeof model === "string" && /(?:^|\/)\s*fx(?:q36|q4|ds)\s*(?:[/[]|$)/i.test(model);
const deny = () => new Response(null, { status: 403 });
const hashId = id => createHash("sha256").update(id).digest("hex");

// Returning null is permitted only for ordinary, non-reserved models.
export async function localJob(request, model, raw, options) {
  if (!reserved(model)) return null;
  try {
    const { env, lookup, denied, dispatch } = options;
    const url = new URL(request.url);
    const [device, bare] = model.split("/");
    const route = routes[device];
    if (!route || model !== device + "/" + route.model || !route.switches.every(name => env[name] === "1") ||
        url.pathname !== "/v1/chat/completions" || url.search || request.method !== "POST" ||
        !raw || raw.length > 2048 || request.headers.get("content-type") !== "application/json" ||
        ["x-api-key", "x-goog-api-key", "content-encoding"].some(k => request.headers.has(k))) return deny();
    const auth = /^Bearer ([^\s,]+)$/.exec(request.headers.get("authorization") ?? "");
    if (!auth) return deny();
    const key = await lookup(auth[1]);
    if (!key?.isActive || typeof key.id !== "string" || !key.id || await denied(request, model)) return deny();
    const pins = [env.LOCAL_FLEET_ID_SHA256, env.LOCAL_VANTAGE_ID_SHA256];
    if (pins[0] === pins[1] || !pins.every(p => /^[a-f0-9]{64}$/.test(p))) return deny();
    const caller = hashId(key.id);
    const source = ["fleet", "vantage"][pins.indexOf(caller)];
    if (!source) return deny();

    // Byte equality also rejects duplicate keys and instructions before any upstream request.
    const content = JSON.parse(raw.toString("utf8")).messages[0].content;
    const { ok, failed, overdue, unknown, receipt } = JSON.parse(content.slice(route.prompt.length + 1));
    const counts = [ok, failed, overdue, unknown];
    if (!counts.every(n => Number.isInteger(n) && n >= 0 && n <= 1000000) ||
        !counts.some(Boolean) || typeof receipt !== "string" || !/^[a-f0-9]{32}$/.test(receipt)) return deny();
    const data = JSON.stringify({ source, ok, failed, overdue, unknown, receipt });
    const messages = [{ role: "user", content: route.prompt + "\n" + data }];
    if (!raw.equals(Buffer.from(JSON.stringify({ model, messages })))) return deny();
    const answer = route.answer({ failed, overdue, unknown });
    const payload = { model: bare, messages, temperature: 0, stream: false, ...route.settings };
    const meta = { caller, source, device, model, receipt };
    const actual = await dispatch(meta, payload, answer);
    if (!actual) return new Response(null, { status: 503 });
    const message = { role: "assistant", content: JSON.stringify(actual) };
    return Response.json({ id: receipt, model, choices: [{ finish_reason: "stop", message }] },
      { headers: { "cache-control": "no-store" } });
  } catch {
    return deny();
  }
}
