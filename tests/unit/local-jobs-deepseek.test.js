// Whole path: chat handler, route table and dispatch are real, up to a loopback server that
// stands in for the model servers. Only storage, credentials and paid providers are replaced.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmod, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({ dir: "", port: 0, silent: false, targets: [], credentials: vi.fn(), core: vi.fn() }));
vi.mock("node:http", async importOriginal => {
  const http = await importOriginal();
  return { ...http, request: (o, cb) => {
    fx.targets.push(`${o.method} ${o.host}:${o.port}${o.path}`);
    // Silent: a real socket that never connects, as with a host that is off. Its name lookup never ends.
    const silent = fx.silent ? { host: "never.invalid", lookup: () => {} } : {};
    return http.request({ ...o, host: "127.0.0.1", port: fx.port, ...silent }, cb);
  } };
});
vi.mock("@/sse/services/localDispatch.mjs", async importOriginal => {
  const { dispatch } = await importOriginal();
  return { dispatch: (meta, payload, answer) => dispatch(meta, payload, answer, fx.dir) };
});
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false }), getModelAliases: async () => ({}),
  getComboByName: async () => null, getCombos: async () => [], getProviderConnections: async () => [],
  // An operator prefix equal to the device: without the reserved check this would be a paid route.
  getProviderNodes: async ({ type }) => type === "openai-compatible"
    ? [{ id: "node-a", prefix: "fxds" }, { id: "node-b", prefix: "near" }] : [],
  getProviderConnectionById: async () => null, getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => ({ id: "fixture", isActive: true }) }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: fx.credentials, markAccountUnavailable: async () => ({ shouldFallback: false }),
  clearAccountError: vi.fn(), extractApiKey: () => null, isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_, c) => c, updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: fx.core }));
const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { dispatch } = await vi.importActual("../../src/sse/services/localDispatch.mjs");
const { routes } = await import("../../src/sse/services/localJobs.mjs");

const ds = "fxds/DeepSeek-V4.1-Flash-1214", q4 = "fxq4/Qwen4-35B-A3B", q36 = "fxq36/Qwen3.6-35B-A3B";
const severity = "Return only JSON with key severity. Use incident if failed is positive, else delayed if overdue is positive, else unverified if unknown is positive, else healthy.";
const investigate = "Return only JSON with key investigate. Use failures if failed is positive and at least overdue. Else use schedule if overdue is positive. Else use evidence if unknown is positive. Else use none.";
const receipt = "d".repeat(32), dsPost = "POST 100.64.0.9:8083/v1/chat/completions";
const job = prompt => prompt + "\n" + JSON.stringify({ source: "fleet", ok: 1, failed: 0, overdue: 2, unknown: 0, receipt });
const ask = (model = ds, prompt = severity) => handleChat(new Request("http://localhost/v1/chat/completions", {
  method: "POST", body: JSON.stringify({ model, messages: [{ role: "user", content: job(prompt) }] }),
  headers: { authorization: "Bearer fixture", "content-type": "application/json" },
}), null, true);

// Built from the door note (field names, reasoning_content, no tool_calls) and from receipts the same engine wrote with
// other models (the values). It is NOT a captured DeepSeek reply: none was kept.
const envelope = (model, finish, message) => ({
  id: "chatcmpl-3d5a88b37df8e273ccd163b3e764d686", object: "chat.completion", created: 1792325053, model,
  choices: [{ index: 0, message: { role: "assistant", reasoning_content: "secret thinking", ...message }, finish_reason: finish }],
  usage: { prompt_tokens: 20, completion_tokens: 21, total_tokens: 41 }, exact_mode: "exact",
  tensorfold: { enable_thinking: true, reasoning_effort: "high", engine: "lanes" },
  speculative: { rounds: 20, drafted: 0, accepted: 0, acceptance_rate: 0 },
});
const plain = (model, finish, message) =>
  ({ model, choices: [{ finish_reason: finish, message: { role: "assistant", ...message } }] });

let server, bodies, reply;
beforeEach(async () => {
  vi.clearAllMocks();
  fx.targets = []; fx.silent = false; bodies = [];
  fx.dir = await mkdtemp(join(tmpdir(), "job-ds-"));
  await chmod(fx.dir, 0o700);
  const env = { LOCAL_JOBS: "1", LOCAL_JOBS_DS: "1", LOCAL_JOBS_HOST: "100.64.0.4", LOCAL_JOBS_DS_HOST: "100.64.0.9",
    LOCAL_FLEET_ID_SHA256: createHash("sha256").update("fixture").digest("hex"), LOCAL_VANTAGE_ID_SHA256: "a".repeat(64) };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  fx.credentials.mockResolvedValue({ connectionId: "c", connectionName: "c" });
  fx.core.mockImplementation(async () => ({ success: true, response: Response.json({ choices: [] }) }));
  reply = { status: 200, finish: "stop", message: {}, content: '{"severity":"delayed"}' };
  server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    if (req.method === "GET") return res.end('[{"n_ctx":32768,"is_processing":false}]');
    bodies.push(body);
    if (reply.hang) return;
    if (reply.drop) return req.socket.destroy();
    res.statusCode = reply.status;
    if (reply.cut) return res.writeHead(reply.status, { "content-length": 99 }).write("{", () => res.destroy());
    const asked = JSON.parse(body).model;
    const shape = asked === routes.fxds.model ? envelope : plain;
    res.end(reply.raw ?? JSON.stringify(shape(reply.model ?? asked, reply.finish, { content: reply.content, ...reply.message })));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  fx.port = server.address().port;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  await rm(fx.dir, { recursive: true, force: true });
  // Holds for every case in this file, answered or refused.
  expect(fx.credentials).not.toHaveBeenCalled();
  expect(fx.core).not.toHaveBeenCalled();
});

it("sends one exact request to its own host and port, and drops the thinking", async () => {
  const limit = vi.spyOn(AbortSignal, "timeout");
  // Longer than the 64 KiB a Qwen reply may have.
  reply.message = { reasoning_content: "secret".repeat(15000), reasoning: "secret" };
  const response = await ask();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id: receipt, model: ds,
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: '{"severity":"delayed"}' } }] });
  expect(fx.targets).toEqual([dsPost]);
  expect(bodies).toEqual([JSON.stringify({ model: "DeepSeek-V4.1-Flash-1214",
    messages: [{ role: "user", content: job(severity) }], temperature: 0, stream: false, max_tokens: 16384 })]);
  expect(limit.mock.calls).toEqual([[660000]]);
  const files = await readdir(fx.dir);
  expect(files).toEqual([expect.stringMatching(/-fleet-fxds\.json$/)]);
  const log = await readFile(join(fx.dir, files[0]), "utf8");
  expect(JSON.parse(log)).toMatchObject({ device: "fxds", receipt, status: "verified" });
  expect(log).not.toContain("secret");
});

it.each([
  [q4, severity, 8081, '{"severity":"delayed"}'],
  [q36, investigate, 8082, '{"investigate":"schedule"}'],
])("keeps the request to %s as it was", async (model, prompt, port, content) => {
  const limit = vi.spyOn(AbortSignal, "timeout");
  vi.stubEnv("LOCAL_JOBS_DS", undefined);
  vi.stubEnv("LOCAL_JOBS_DS_HOST", undefined);
  reply.content = content;
  expect((await ask(model, prompt)).status).toBe(200);
  expect(fx.targets).toEqual([`GET 100.64.0.4:${port}/slots`, `POST 100.64.0.4:${port}/v1/chat/completions`]);
  expect(bodies).toEqual([`{"model":"${model.split("/")[1]}","messages":[{"role":"user","content":${JSON.stringify(job(prompt))}}],` +
    '"temperature":0,"stream":false,"max_tokens":256,"chat_template_kwargs":{"enable_thinking":false}}']);
  expect(limit.mock.calls).toEqual([[170000]]);
});

it.each([
  ["its switch unset", { LOCAL_JOBS_DS: undefined }],
  ["its switch not exactly 1", { LOCAL_JOBS_DS: "true" }],
  ["the main switch off", { LOCAL_JOBS: "0" }],
])("is refused like an unknown device with %s", async (_, env) => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const off = await ask(), unknown = await ask("fxds/other");
  expect([off.status, await off.text(), [...off.headers]]).toEqual([403, "", []]);
  expect([unknown.status, await unknown.text(), [...unknown.headers]]).toEqual([403, "", []]);
  expect(fx.targets).toEqual([]);
});

it.each([
  "fxds/Qwen4-35B-A3B", "fxq4/DeepSeek-V4.1-Flash-1214", "fxq36/Qwen4-35B-A3B", "FXDS/DeepSeek-V4.1-Flash-1214",
  "x/" + ds, "constructor/fxds", ds + "/x", ds + "[1m]", "fxds", "fxds[1m]", " fxds [1m]", "fxq4[1m]", "fxq36[1m]/undefined",
])("refuses the wrong pair or name %s at the entry", async model => {
  expect((await ask(model)).status).toBe(403);
  expect(fx.targets).toEqual([]);
});

it("never uses another route's host, or one outside the private range", async () => {
  for (const host of [undefined, "", "127.0.0.1", "8.8.8.8"]) {
    vi.stubEnv("LOCAL_JOBS_DS_HOST", host);
    expect((await ask()).status).toBe(503);
  }
  expect(fx.targets).toEqual([]);
});

const refusals = [400, 404, 411, 413, 429, 502, 503, 504].map(status => [`error ${status}`, { status }]);
const refusalBodies = [
  ["complete", {}],
  ["truncated", { cut: true }],
  ["oversized", { message: { reasoning: "x".repeat(262144) } }],
];
const wrong = ["a wrong answer", { content: '{"severity":"healthy"}' }];
const noTools = ["an empty tool list", { message: { tool_calls: [] } }];
const tool = ["a tool call", { message: { tool_calls: [{}] } }];
const notJson = [["a 200 that is not JSON", { raw: "oops" }], ["an empty 200", { raw: "" }]];
// Fails once, then asks again with a good reply: 200 only if the lock was released.
const failThenRetry = async (change, model = ds) => {
  const good = { ...reply };
  const prompt = model === q36 ? investigate : severity;
  fx.silent = !!change.silent;
  Object.assign(reply, change);
  const first = await ask(model, prompt);
  expect([first.status, await first.text()]).toEqual([503, ""]);
  const locked = (await readdir(fx.dir)).includes(model.split("/")[0] + ".lock");
  if (change.down) await new Promise(done => server.listen(fx.port, "127.0.0.1", done));
  reply = good;
  fx.silent = false;
  expect((await ask(model, prompt)).status).toBe(locked ? 503 : 200);
  return locked;
};
const stop = () => new Promise(done => server.close(done));
// Shortens only the 5 second wait for a connection.
const quickConnect = () => {
  const real = setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation((run, ms, ...rest) => real(run, ms === 5000 ? 50 : ms, ...rest));
};

it.each([...refusals, ["error 500", { status: 500 }]].flatMap(([statusLabel, change]) =>
  refusalBodies.map(([bodyLabel, body]) => [statusLabel, bodyLabel, { ...change, ...body }])
))("checks the DeepSeek lock after %s with a %s body", async (_, bodyLabel, change) => {
  const releases = bodyLabel === "complete" && change.status !== 500;
  expect(await failThenRetry(change)).toBe(!releases);
  expect(fx.targets).toEqual(releases ? [dsPost, dsPost] : [dsPost]);
});

it.each([q4, q36])("keeps the %s lock for every refusal status and body form", async model => {
  const lock = join(fx.dir, model.split("/")[0] + ".lock");
  if (model === q36) reply.content = '{"investigate":"schedule"}';
  for (const [, change] of [...refusals, ["error 500", { status: 500 }]]) {
    for (const [, body] of refusalBodies) {
      expect(await failThenRetry({ ...change, ...body }, model)).toBe(true);
      await rm(lock);
    }
  }
});

it("reports not available when nothing listens, and releases the lock", async () => {
  await stop();
  expect(await failThenRetry({ down: true })).toBe(false);
  expect(fx.targets).toEqual([dsPost, dsPost]);
});

it("reports not available when the host never connects, and releases the lock", async () => {
  quickConnect();
  expect(await failThenRetry({ silent: true })).toBe(false);
  expect(fx.targets).toEqual([dsPost, dsPost]);
  expect(bodies).toHaveLength(1);
});

it.each([
  ["an answer cut off by length", { finish: "length" }],
  ["another finish reason", { finish: "tool_calls" }],
  ["another model name", { model: "DeepSeek-V4.1-Flash" }],
  wrong, tool,
  ["tool calls that are not a list", { message: { tool_calls: { length: 0 } } }],
  ["the answer only in the thinking", { content: "", message: { reasoning_content: '{"severity":"delayed"}' } }],
  ["an answer in a code fence", { content: '```json\n{"severity":"delayed"}\n```' }],
])("reports not available after %s and releases the lock", async (_, change) => {
  expect(await failThenRetry(change)).toBe(false);
  expect(fx.targets).toEqual([dsPost, dsPost]);
});

it.each([
  ["an answer cut off midway", { cut: true }],
  ["a dropped connection", { drop: true }],
  ["an oversized reply", { message: { reasoning: "x".repeat(262144) } }],
  ...notJson,
])("reports not available after %s and stays locked", async (_, change) => {
  expect(await failThenRetry(change)).toBe(true);
  expect(fx.targets).toEqual([dsPost]);
});

it.each([[undefined], [null], [[]]])("accepts tool_calls %j", async tool_calls => {
  reply.message = { tool_calls };
  const response = await ask();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id: receipt, model: ds,
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: '{"severity":"delayed"}' } }] });
  expect(await readdir(fx.dir)).not.toContain("fxds.lock");
});

it.each([[false], [true], [0], [1], [""], ["tool"], [{}]])("rejects malformed tool_calls %j", async tool_calls => {
  expect(await failThenRetry({ message: { tool_calls } })).toBe(false);
  expect(fx.targets).toEqual([dsPost, dsPost]);
});

it.each([[undefined], [null], [false], [0], [""]])("preserves Qwen acceptance of tool_calls %j", async tool_calls => {
  reply.message = { tool_calls };
  expect((await ask(q4)).status).toBe(200);
});

it("keeps Qwen's lock rules: errors lock, a complete wrong answer does not", async () => {
  for (const [, change] of [wrong, tool, noTools]) expect(await failThenRetry(change, q4)).toBe(false);
  quickConnect();
  for (const [, change] of [...refusals, ...notJson, ["", { silent: true }]]) {
    expect(await failThenRetry(change, q4)).toBe(true);
    await rm(join(fx.dir, "fxq4.lock"));
  }
  await stop();
  expect(await failThenRetry({ down: true }, q4)).toBe(true);
});

it("reports not available after its time limit, and stays locked without blocking Qwen", async () => {
  const real = AbortSignal.timeout.bind(AbortSignal);
  const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => real(100));
  reply.hang = true;
  expect((await ask()).status).toBe(503);
  expect(limit.mock.calls).toEqual([[660000]]);
  expect(await readdir(fx.dir)).toContain("fxds.lock");
  reply.hang = false;
  limit.mockRestore();
  expect((await ask()).status).toBe(503);
  expect(fx.targets).toEqual([dsPost]);
  expect((await ask(q4)).status).toBe(200);
});

it("has no rule for an unknown device, and a frozen table", async () => {
  const send = vi.fn();
  for (const device of ["fxq5", "constructor"])
    expect(await dispatch({ device, source: "fleet", receipt }, {}, {}, fx.dir, send, "100.64.0.9")).toBeNull();
  expect(send).not.toHaveBeenCalled();
  expect(await readdir(fx.dir)).toEqual([]);
  for (const o of [routes, ...Object.values(routes), ...Object.values(routes).map(r => r.settings)])
    expect(Object.isFrozen(o)).toBe(true);
});
