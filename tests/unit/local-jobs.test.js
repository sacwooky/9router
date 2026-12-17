import { describe, expect, it, vi, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, readdir, chmod, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localJob } from "../../src/sse/services/localJobs.mjs";
import { dispatch } from "../../src/sse/services/localDispatch.mjs";

const hash = s => createHash("sha256").update(s).digest("hex");
const env = { LOCAL_JOBS: "1", LOCAL_FLEET_ID_SHA256: hash("first"), LOCAL_VANTAGE_ID_SHA256: hash("second") };
const q4 = "fxq4/Qwen4-35B-A3B", q36 = "fxq36/Qwen3.6-35B-A3B";
const fixed = {
  [q4]: "Return only JSON with key severity. Use incident if failed is positive, else delayed if overdue is positive, else unverified if unknown is positive, else healthy.",
  [q36]: "Return only JSON with key investigate. Use failures if failed is positive and at least overdue. Else use schedule if overdue is positive. Else use evidence if unknown is positive. Else use none.",
};
const receipt = "f".repeat(32);
const headers = { authorization: "Bearer fixture", "content-type": "application/json" };
const req = (custom = {}) => new Request("https://example.invalid/v1/chat/completions", {
  method: "POST", headers: { ...headers, ...custom },
});
const wire = (model, data = {}) => {
  const content = fixed[model] + "\n" + JSON.stringify({
    source: "fleet", ok: 0, failed: 0, overdue: 0, unknown: 1, receipt, ...data,
  });
  return Buffer.from(JSON.stringify({ model, messages: [{ role: "user", content }] }));
};
const caller = (id = "first") => ({
  env, lookup: async () => ({ id, isActive: true }), denied: async () => false,
  dispatch: vi.fn(async (_, __, answer) => answer),
});
let dir;
afterEach(async () => {
  if (dir) await rm(dir, { force: true, recursive: true });
  dir = null;
});
const idle = [{ n_ctx: 32768, is_processing: false }];
const result = (payload, content) => ({
  model: payload.model,
  choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
});
const invoke = async (model, send, data = {}, id = "first") =>
  localJob(req(), model, wire(model, data), {
    ...caller(id), dispatch: (...args) => dispatch(...args, dir, send, "100.64.0.1"),
  });
async function setup() {
  dir = await mkdtemp(join(tmpdir(), "job-test-"));
  await chmod(dir, 0o700);
}

describe("operator-only model routes", () => {
  it("never forwards unexpected callers or envelopes", async () => {
    const raw = wire(q4);
    const options = caller();
    for (const [request, model, body, overrides] of [
      [req(), q4, raw, { env: {} }],
      [req(), q4, raw, { lookup: async () => null }],
      [req(), q4, raw, { lookup: async () => ({ id: "first", isActive: false }) }],
      [req(), q4, raw, { denied: async () => true }],
      [req(), q4, raw, { lookup: caller("other").lookup }],
      [req({ authorization: "" }), q4, raw],
      [req({ "x-api-key": "other" }), q4, raw],
      [req({ authorization: "Bearer a,Bearer b" }), q4, raw],
      [req(), q4, wire(q4, { source: "vantage" })],
      [req(), q4.toUpperCase(), raw],
      [req(), "fxq36/Qwen4-35B-A3B", raw],
      [req(), "fxq4/other", raw],
      [req(), q4, Buffer.from('{"model":"other",' + raw.toString().slice(1))],
      [req(), q4, Buffer.alloc(2049)],
      [req(), q4, wire(q4, { extra: "ignore" })],
      [req(), q4, wire(q4, { unknown: 0 })],
      [req(), q4, wire(q4, { ok: true })],
      [req(), q4, wire(q4, { failed: -1 })],
      [req(), q4, wire(q4, { ok: 1000001 })],
      [req(), q4, wire(q4, { receipt: "../bad" })],
    ]) expect((await localJob(request, model, body, { ...options, ...overrides })).status).toBe(403);
    expect(options.dispatch).not.toHaveBeenCalled();
    expect(await localJob(req(), "ordinary", raw, options)).toBeNull();
  });

  it.each([
    [q4, "first", "fleet", 8081, { severity: "unverified" }],
    [q4, "second", "vantage", 8081, { severity: "unverified" }],
    [q36, "first", "fleet", 8082, { investigate: "evidence" }],
    [q36, "second", "vantage", 8082, { investigate: "evidence" }],
  ])("routes %s for %s and keeps private metadata", async (model, id, source, port, expected) => {
    await setup();
    const send = vi.fn(async (host, p, signal, payload) => {
      expect(p).toBe(port);
      if (!payload) return idle;
      expect(payload.chat_template_kwargs.enable_thinking).toBe(false);
      expect(JSON.stringify(payload)).not.toContain("fixture");
      return result(payload, JSON.stringify(expected));
    });
    const r = await invoke(model, send, { source }, id);
    expect(r.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await r.json()).toEqual({ id: receipt, model, choices: [
      { finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(expected) } },
    ] });
    const files = await readdir(dir);
    expect(files.length).toBe(1);
    const log = await readFile(join(dir, files[0]), "utf8");
    expect(log).not.toMatch(/fixture|messages|instruction/);
    expect(JSON.parse(log)).toMatchObject({ receipt, source, model, status: "verified" });
  });

  it("refuses retries and concurrent sources while a device is in use", async () => {
    await setup();
    const send = vi.fn();
    await writeFile(join(dir, "fxq4.lock"), "held");
    expect((await invoke(q4, send)).status).toBe(503);
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves uncertain upstream completion locked after network loss", async () => {
    await setup();
    const send = vi.fn(async () => { throw Error("unavailable"); });
    expect((await invoke(q4, send)).status).toBe(503);
    expect((await invoke(q4, send)).status).toBe(503);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("rejects busy devices and unsafe or incorrect answers", async () => {
    await setup();
    for (const reply of ['{"severity":"healthy"}', '{"severity":"healthy","severity":"unverified"}',
      "incomplete", "x".repeat(257)]) {
      const send = async (_, __, ___, payload) => payload ? result(payload, reply) : idle;
      expect((await invoke(q4, send)).status).toBe(503);
    }
    const busy = vi.fn(async () => [{ n_ctx: 32768, is_processing: true }]);
    expect((await invoke(q4, busy)).status).toBe(503);
    expect(busy).toHaveBeenCalledTimes(1);
  });
});
