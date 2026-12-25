// The chat handler's own guards: the declared body size, and reserved names that arrive
// through a combo or an alias. Each refusal is paired with an ordinary target that is served.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({
  aliases: {
    "to-provider": "fxq4/Qwen4-35B-A3B", "to-model": "openrouter/fxq4/other",
    "to-ordinary": "openrouter/x-ai/grok-4.6",
  },
  combos: [
    { name: "reserved-member", models: ["fxq4/Qwen4-35B-A3B"] },
    { name: "ordinary-member", models: ["near/Qwen4-35B-A3B"] },
  ],
  credentials: vi.fn(), core: vi.fn(), dispatch: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }),
  getModelAliases: async () => fx.aliases,
  getComboByName: async name => fx.combos.find(c => c.name === name) || null,
  // Operator-defined prefixes: "fxq4" would otherwise resolve to an ordinary provider id.
  getProviderNodes: async ({ type }) => type === "openai-compatible"
    ? [{ id: "node-a", prefix: "fxq4" }, { id: "node-b", prefix: "near" }] : [],
  getCombos: async () => fx.combos,
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => ({ id: "fixture", isActive: true }) }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/localDispatch.mjs", () => ({ dispatch: fx.dispatch }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: fx.credentials, markAccountUnavailable: async () => ({ shouldFallback: false }),
  clearAccountError: vi.fn(), extractApiKey: () => null, isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_, c) => c, updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: fx.core }));
const { handleChat } = await import("../../src/sse/handlers/chat.js");

const post = (body, headers) => handleChat(new Request("http://localhost/v1/chat/completions", {
  method: "POST", body: JSON.stringify(body),
  headers: { authorization: "Bearer fixture", "content-type": "application/json", ...headers },
}), null, true);
beforeEach(() => {
  vi.clearAllMocks();
  // Routes on, so a refusal cannot come from the off switch or the ambient environment.
  vi.stubEnv("LOCAL_JOBS", "1");
  vi.stubEnv("LOCAL_FLEET_ID_SHA256", createHash("sha256").update("fixture").digest("hex"));
  vi.stubEnv("LOCAL_VANTAGE_ID_SHA256", "a".repeat(64));
  fx.credentials.mockResolvedValue({ connectionId: "c", connectionName: "c" });
  fx.core.mockImplementation(async () => ({ success: true, response: Response.json({ choices: [] }) }));
  fx.dispatch.mockImplementation(async (_, __, answer) => answer);
});
afterEach(() => vi.unstubAllEnvs());

it.each([
  ["a combo member", "reserved-member", "ordinary-member"],
  ["an alias to a reserved provider", "to-provider", "to-ordinary"],
  ["an alias to a reserved model", "to-model", "to-ordinary"],
])("refuses a reserved name reached through %s", async (_, refused, served) => {
  const ask = model => post({ model, messages: [{ role: "user", content: "hi" }] });
  expect((await ask(served)).status).toBe(200);
  expect(fx.core).toHaveBeenCalledTimes(1);
  vi.clearAllMocks();
  expect((await ask(refused)).status).toBe(403);
  expect(fx.credentials).not.toHaveBeenCalled();
  expect(fx.core).not.toHaveBeenCalled();
  expect(fx.dispatch).not.toHaveBeenCalled();
});

it("admits a declared size of 2048 bytes and refuses 2049", async () => {
  const input = { source: "fleet", ok: 1, failed: 0, overdue: 0, unknown: 0, receipt: "e".repeat(32) };
  const content = "Return only JSON with key severity. Use incident if failed is positive, else delayed if overdue is positive, else unverified if unknown is positive, else healthy.\n" + JSON.stringify(input);
  const job = { model: "fxq4/Qwen4-35B-A3B", messages: [{ role: "user", content }] };
  expect((await post(job, { "content-length": "2048" })).status).toBe(200);
  expect((await post(job, { "content-length": "2049" })).status).toBe(403);
  expect(fx.dispatch).toHaveBeenCalledTimes(1);
});
