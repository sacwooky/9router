import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, it } from "vitest";

const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "9r-local-served-"));
const { GET, buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const db = await import("../../src/lib/localDb.js");
const { getAdapter } = await import("../../src/lib/db/driver.js");
const adapter = await getAdapter();
const upstreams = new Map();
const realFetch = globalThis.fetch;
let clock;
const realNow = performance.now.bind(performance);
let origin;
let providerSequence = 0;

const server = createServer((request, response) => {
  const upstream = upstreams.get(request.url);
  if (!upstream) return response.writeHead(404).end();
  upstream.requests.push(request.headers);
  if (upstream.disconnect) return request.socket.destroy();
  if (upstream.location) return response.writeHead(302, { Location: upstream.location }).end();
  response.writeHead(upstream.status, { "Content-Type": "application/json" });
  const body = upstream.body ?? JSON.stringify({ data: [{ id: "org/model" }] });
  if (upstream.stalled) {
    response.flushHeaders();
    // If the router fails to abort, finish late so the elapsed-time assertion can fail.
    const delayedBody = setTimeout(() => response.end(body), 3800);
    response.once("close", () => clearTimeout(delayedBody));
    return;
  }
  response.end(body);
});

beforeAll(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  globalThis.fetch = (url, init) => {
    if (!String(url).startsWith(`${origin}/`)) return Promise.resolve(new Response(null, { status: 503 }));
    return realFetch(url, init);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (clock !== undefined) {
    Object.defineProperty(performance, "now", { value: realNow, configurable: true });
    clock = undefined;
  }
  upstreams.clear();
  adapter.run("DELETE FROM providerConnections");
  adapter.run("DELETE FROM providerNodes");
  adapter.run("DELETE FROM apiKeys");
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function add(prefix, options = {}) {
  const path = `/fixture-${++providerSequence}/v1`;
  const requestsPath = `${path}/models`;
  const upstream = { status: 200, requests: [], requestsPath, ...options };
  upstreams.set(requestsPath, upstream);
  const provider = options.provider ?? `openai-compatible-chat-${providerSequence}`;
  const baseUrl = `${origin}${path}`;
  if (!options.provider) {
    await db.createProviderNode({ id: provider, type: "openai-compatible", apiType: "chat", prefix, baseUrl });
  }
  await db.createProviderConnection({
    provider, authType: "apikey", name: path, apiKey: "fixture-only",
    isActive: !options.inactive,
    priority: options.priority,
    providerSpecificData: { prefix, baseUrl, enabledModels: options.enabledModels ?? ["org/model", "other"] },
  });
  return Object.assign(upstream, { provider });
}

const recursion = { "x-9r-internal-models-fetch": "1" };
async function list(headers) {
  const response = await GET(new Request("http://router.test/v1/models", { headers }));
  assert.equal(response.status, 200);
  return (await response.json()).data;
}

function row(rows, prefix, id = "org/model") {
  const entry = rows.find((item) => item.id === `${prefix}/${id}`);
  assert.ok(entry, `missing row: ${prefix}/${id}`);
  return entry;
}

it("adds only served to exact local rows and leaves other providers byte-identical", async () => {
  const prefixes = ["local4", "local36", "localds"];
  const upstreams = await Promise.all(prefixes.map((prefix) => add(prefix)));
  const remote = await add("external");
  const baseline = await list(recursion);
  const expected = baseline.map((entry) => (
    prefixes.some((prefix) => entry.id === `${prefix}/org/model`)
      ? { ...entry, served: true }
      : entry
  ));
  assert.equal(JSON.stringify(await list()), JSON.stringify(expected));
  for (const upstream of upstreams) {
    assert.equal(upstream.requests.length, 1);
    assert.equal(upstream.requests[0]["x-9r-internal-models-fetch"], "1");
    assert.equal(upstream.requests[0].authorization, "Bearer fixture-only");
  }
  assert.equal(remote.requests.length, 0);
});

for (const [label, options] of [
  ["non-200", { status: 201 }],
  ["bad JSON", { body: "invalid" }],
  ["different id", { body: '{"data":[{"id":"ORG/model"}]}' }],
  ["name only", { body: '{"data":[{"name":"org/model"}]}' }],
]) {
  it(`omits served for ${label} and keeps the saved row`, async () => {
    const upstream = await add("local4", options);
    assert.equal(Object.hasOwn(row(await list(), "local4"), "served"), false);
    assert.equal(upstream.requests.length, 1);
  });
}

it("retains rows and probes two stalled response bodies within one timeout", async () => {
  const stalled = await Promise.all(["local4", "local36"].map((prefix) => add(prefix, { stalled: true })));
  const start = performance.now();
  const data = await list();
  assert.ok(performance.now() - start < 3500, "both probes must fit within one deadline");
  for (const prefix of ["local4", "local36"]) assert.equal(Object.hasOwn(row(data, prefix), "served"), false);
  for (const upstream of stalled) assert.equal(upstream.requests.length, 1);
});

it("does not follow an upstream redirect and shares discovery for a connection with no saved IDs", async () => {
  const discovery = await add("local4", { enabledModels: [] });
  const redirect = await add("local36", { location: discovery.requestsPath });
  const data = await list();
  assert.equal(row(data, "local4").served, true);
  assert.equal(Object.hasOwn(row(data, "local36"), "served"), false);
  assert.equal(discovery.requests.length, 1);
  assert.equal(redirect.requests.length, 1);
});

it("shares concurrent and sequential probes and withdraws served after expiry and refusal", async () => {
  const upstream = await add("localds");
  const now = performance.now();
  clock = now;
  Object.defineProperty(performance, "now", { value: () => clock, configurable: true });
  const lists = await Promise.all([list(), list(), list()]);
  for (const data of [...lists, await list()]) assert.equal(row(data, "localds").served, true);
  // Destroy the socket without a response, as with an unreachable upstream.
  upstream.disconnect = true;
  clock = now + 3999;
  assert.equal(row(await list(), "localds").served, true);
  assert.equal(upstream.requests.length, 1);
  clock = now + 4000;
  assert.equal(Object.hasOwn(row(await list(), "localds"), "served"), false);
  assert.ok(upstream.requests.length > 1);
});

it("skips probes for recursive requests even with warm data", async () => {
  const { requests } = await add("local4");
  assert.equal(Object.hasOwn(row(await list(recursion), "local4"), "served"), false);
  assert.equal(Object.hasOwn(row(await buildModelsList(["llm"], { skipDynamicFetch: true }), "local4"), "served"), false);
  assert.equal(requests.length, 0);
  assert.equal(row(await list(), "local4").served, true);
  assert.equal(Object.hasOwn(row(await list(recursion), "local4"), "served"), false);
  assert.equal(requests.length, 1);
});

it("does not borrow a positive result from a duplicate connection or a shadowed provider", async () => {
  const inactive = await add("local4", { inactive: true });
  const first = await add("local4", { status: 503, provider: inactive.provider });
  const duplicate = await add("local4", { provider: first.provider });
  const shadow = await add("local4", {
    priority: 10, enabledModels: ["org/model", "shadow"], body: '{"data":[{"id":"org/model"},{"id":"shadow"}]}',
  });
  const data = await list();
  assert.equal(Object.hasOwn(row(data, "local4"), "served"), false);
  assert.equal(row(data, "local4", "shadow").served, true);
  assert.equal(first.requests.length, 1);
  assert.equal(shadow.requests.length, 1);
  assert.equal(inactive.requests.length, 0);
  assert.equal(duplicate.requests.length, 0);
});

it("keeps served after restricted-key filtering", async () => {
  await add("local4");
  const key = await db.createApiKey("local models fixture", "fixture");
  await db.updateApiKey(key.id, { access: { restricted: true, allow: ["local4/org/model"] } });
  const data = await list({ authorization: `Bearer ${key.key}` });
  assert.deepEqual(data.map((entry) => entry.id), ["local4/org/model"]);
  assert.equal(data[0].served, true);
});
