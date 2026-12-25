import { createHash } from "node:crypto";

const prompts = {
  "fxq4/Qwen4-35B-A3B": "Return only JSON with key severity. Use incident if failed is positive, else delayed if overdue is positive, else unverified if unknown is positive, else healthy.",
  "fxq36/Qwen3.6-35B-A3B": "Return only JSON with key investigate. Use failures if failed is positive and at least overdue. Else use schedule if overdue is positive. Else use evidence if unknown is positive. Else use none.",
};

export const reserved = model => typeof model === "string" && /(?:^|\/)\s*fxq(?:36|4)(?:\s*\/|$)/i.test(model);
const deny = () => new Response(null, { status: 403 });
const hashId = id => createHash("sha256").update(id).digest("hex");

// Returning null is permitted only for ordinary, non-reserved models.
export async function localJob(request, model, raw, options) {
  if (!reserved(model)) return null;
  try {
    const { env, lookup, denied, dispatch } = options;
    const url = new URL(request.url);
    if (env.LOCAL_JOBS !== "1" || !Object.hasOwn(prompts, model) ||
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
    const { ok, failed, overdue, unknown, receipt } = JSON.parse(content.slice(prompts[model].length + 1));
    const counts = [ok, failed, overdue, unknown];
    if (!counts.every(n => Number.isInteger(n) && n >= 0 && n <= 1000000) ||
        !counts.some(Boolean) || typeof receipt !== "string" || !/^[a-f0-9]{32}$/.test(receipt)) return deny();
    const data = JSON.stringify({ source, ok, failed, overdue, unknown, receipt });
    const messages = [{ role: "user", content: prompts[model] + "\n" + data }];
    if (!raw.equals(Buffer.from(JSON.stringify({ model, messages })))) return deny();
    const [device, bare] = model.split("/");
    const answer = device === "fxq4"
      ? { severity: failed ? "incident" : overdue ? "delayed" : unknown ? "unverified" : "healthy" }
      : { investigate: failed && failed >= overdue ? "failures" : overdue ? "schedule" : unknown ? "evidence" : "none" };
    const payload = { model: bare, messages, temperature: 0, stream: false, max_tokens: 256,
      chat_template_kwargs: { enable_thinking: false } };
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
