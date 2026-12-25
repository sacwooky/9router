// Each case changes one field of a request, reply or host setup that is otherwise accepted.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// dispatch only accepts 100.64.0.0/10 hosts, so the socket is pointed at a real loopback server.
const net = vi.hoisted(() => ({ port: 0 }));
vi.mock("node:http", async importOriginal => {
  const http = await importOriginal();
  return { ...http, request: (o, cb) => http.request({ ...o, host: "127.0.0.1", port: net.port }, cb) };
});
const { localJob, reserved } = await import("../../src/sse/services/localJobs.mjs");
const { dispatch } = await import("../../src/sse/services/localDispatch.mjs");

const hash = s => createHash("sha256").update(s).digest("hex");
const q4 = "fxq4/Qwen4-35B-A3B", q36 = "fxq36/Qwen3.6-35B-A3B", receipt = "f".repeat(32);
const prompts = {
  [q4]: "Return only JSON with key severity. Use incident if failed is positive, else delayed if overdue is positive, else unverified if unknown is positive, else healthy.",
  [q36]: "Return only JSON with key investigate. Use failures if failed is positive and at least overdue. Else use schedule if overdue is positive. Else use evidence if unknown is positive. Else use none.",
};
const run = async ({ model = q4, data, env, key, headers, path = "/v1/chat/completions", method = "POST" } = {}) => {
  const input = { source: "fleet", ok: 1, failed: 0, overdue: 0, unknown: 0, receipt, ...data };
  const raw = Buffer.from(JSON.stringify({ model, messages: [{ role: "user", content: prompts[model] + "\n" + JSON.stringify(input) }] }));
  const send = vi.fn(async (_, __, answer) => answer);
  const request = new Request("http://localhost" + path, { method, body: raw,
    headers: { authorization: "Bearer fixture", "content-type": "application/json", ...headers } });
  const response = await localJob(request, model, raw, { dispatch: send, denied: async () => false,
    env: { LOCAL_JOBS: "1", LOCAL_FLEET_ID_SHA256: hash("first"), LOCAL_VANTAGE_ID_SHA256: hash("second"), ...env },
    lookup: async () => ({ id: "first", isActive: true, ...key }) });
  return { status: response.status, calls: send.mock.calls.length, answer: send.mock.calls[0]?.[2] };
};

it.each([
  ["unpinned caller", { key: { id: "other" } }],
  ["unpinned caller that omits its source", { key: { id: "other" }, data: { source: undefined } }],
  ["non-text key id", { key: { id: Buffer.from("first") } }],
  ["empty key id", { key: { id: "" }, env: { LOCAL_FLEET_ID_SHA256: hash("") } }],
  ["identical pins", { env: { LOCAL_VANTAGE_ID_SHA256: hash("first") } }],
  ["malformed second pin", { env: { LOCAL_VANTAGE_ID_SHA256: "bad" } }],
  ["other path", { path: "/v1/messages" }],
  ["query string", { path: "/v1/chat/completions?x=1" }],
  ["other method", { method: "PUT" }],
  ["other content type", { headers: { "content-type": "text/plain" } }],
  ["second key header", { headers: { "x-goog-api-key": "other" } }],
  ["encoded body", { headers: { "content-encoding": "gzip" } }],
  ["fractional count", { data: { ok: 1.5 } }],
  ["non-text receipt", { data: { receipt: [receipt] } }],
])("refuses a request with only this wrong: %s", async (_, change) => {
  expect(await run()).toEqual({ status: 200, calls: 1, answer: { severity: "healthy" } });
  expect(await run(change)).toEqual({ status: 403, calls: 0, answer: undefined });
});

it.each([
  [q4, { failed: 1, overdue: 2 }, { severity: "incident" }],
  [q4, { overdue: 1, unknown: 1 }, { severity: "delayed" }],
  [q4, { unknown: 1 }, { severity: "unverified" }],
  [q4, {}, { severity: "healthy" }],
  [q36, { failed: 2, overdue: 2 }, { investigate: "failures" }],
  [q36, { failed: 1, overdue: 2 }, { investigate: "schedule" }],
  [q36, { unknown: 1 }, { investigate: "evidence" }],
  [q36, {}, { investigate: "none" }],
])("expects the fixed answer from %s for %o", async (model, data, answer) => {
  expect(await run({ model, data })).toEqual({ status: 200, calls: 1, answer });
});

it("reserves text names only", () => {
  expect(reserved(q4)).toBe(true);
  expect(reserved([q4])).toBe(false);
});

describe("dispatch", () => {
  let dir, server, seen, reply;
  const slot = { n_ctx: 32768, is_processing: false }, content = '{"severity":"healthy"}';
  const message = { role: "assistant", content }, choice = { finish_reason: "stop", message };
  const payload = { model: "Qwen4-35B-A3B", messages: [] };
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "job-guard-"));
    await chmod(dir, 0o700);
    seen = [];
    reply = { status: 200, slots: [slot], body: { model: payload.model, choices: [choice] }, pad: "" };
    server = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      seen.push([req.method, req.url, req.headers["content-type"], body]);
      if (req.method === "GET") return res.end(JSON.stringify(reply.slots));
      res.statusCode = reply.status;
      res.end(JSON.stringify(reply.body) + reply.pad);
    });
    await new Promise(done => server.listen(0, "127.0.0.1", done));
    net.port = server.address().port;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise(done => server.close(done));
    await rm(dir, { recursive: true, force: true });
  });
  const go = (host = "100.64.0.1") => dispatch({ device: "fxq4", source: "fleet", receipt },
    payload, { severity: "healthy" }, dir, undefined, host);

  it("reads the slots, then posts the payload as JSON", async () => {
    expect(await go()).toEqual({ severity: "healthy" });
    expect(seen).toEqual([["GET", "/slots", undefined, ""],
      ["POST", "/v1/chat/completions", "application/json", JSON.stringify(payload)]]);
  });

  const body = change => ({ body: { model: payload.model, choices: [choice], ...change } });
  const said = change => body({ choices: [{ ...choice, message: { ...message, ...change } }] });
  it.each([
    ["error status", { status: 500 }],
    ["oversized reply", { pad: " ".repeat(65536) }],
    ["slots not a list", { slots: { length: 1, 0: slot } }],
    ["second slot", { slots: [slot, slot] }],
    ["busy slot", { slots: [{ ...slot, is_processing: true }] }],
    ["other context size", { slots: [{ ...slot, n_ctx: 16384 }] }],
    ["other model", body({ model: "other" })],
    ["choices not a list", body({ choices: { length: 1, 0: choice } })],
    ["second choice", body({ choices: [choice, choice] })],
    ["cut-off answer", body({ choices: [{ ...choice, finish_reason: "length" }] })],
    ["other role", said({ role: "user" })],
    ["tool call", said({ tool_calls: [{}] })],
    ["reasoning", said({ reasoning: "x" })],
    ["reasoning content", said({ reasoning_content: "x" })],
    ["long answer", said({ content: content + " ".repeat(256) })],
  ])("rejects a reply with only this wrong: %s", async (_, change) => {
    Object.assign(reply, change);
    expect(await go()).toBeNull();
  });

  it.each(["127.0.0.1", "100.64.0.01", "100.64.0.256"])("never contacts host %s", async host => {
    expect(await go(host)).toBeNull();
    expect(seen).toEqual([]);
  });

  it.each([
    ["open to others", () => chmod(dir, 0o755)],
    ["owned by someone else", () => vi.spyOn(process, "getuid").mockReturnValue(process.getuid() + 1)],
  ])("never sends when the lock folder is %s", async (_, change) => {
    await change();
    expect(await go()).toBeNull();
    expect(seen).toEqual([]);
  });
});
