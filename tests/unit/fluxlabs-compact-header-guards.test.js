// Since v0.6.3 Claude Code can name a second model in a private header, used only for
// compaction turns. Both FluxLabs guards must hold for that model too. Each refusal is
// paired with an ordinary compact target that is served, so the header is really in effect.
import { beforeEach, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({
  combos: [{ name: "fxq4", models: ["openrouter/x-ai/grok-4.6"] }],
  credentials: vi.fn(), core: vi.fn(), dispatch: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }),
  getModelAliases: async () => ({}),
  getComboByName: async name => fx.combos.find(c => c.name === name) || null,
  getProviderNodes: async () => [],
  getCombos: async () => fx.combos,
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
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

const compactTo = model => handleChat(new Request("http://localhost/v1/messages", {
  method: "POST",
  headers: {
    "content-type": "application/json", "user-agent": "claude-cli/2.1.0",
    "x-claude-code-compaction": "auto", "x-9router-compact-model": model,
  },
  body: JSON.stringify({
    model: "openrouter/google/gemma-4-31b-it", max_tokens: 64, stream: true,
    messages: [{ role: "user", content: "Summarize the conversation so far." }],
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  fx.credentials.mockResolvedValue({ connectionId: "c", connectionName: "c" });
  fx.core.mockImplementation(async () => ({ success: true, response: Response.json({ content: [] }) }));
});

it.each([
  ["a metered GPT lane", "openrouter/openai/gpt-5.5-pro"],
  ["a metered Gemini lane", "openrouter/google/gemini-3.5-flash"],
  ["a reserved local model", "fxq4/Qwen4-35B-A3B"],
  ["a combo that carries a reserved name", "fxq4"],
])("refuses %s named in the compact header", async (_, refused) => {
  expect((await compactTo("openrouter/x-ai/grok-4.6")).status).toBe(200);
  expect(fx.core.mock.calls[0][0].modelInfo.model).toBe("x-ai/grok-4.6");
  vi.clearAllMocks();
  expect((await compactTo(refused)).status).toBe(403);
  expect(fx.credentials).not.toHaveBeenCalled();
  expect(fx.core).not.toHaveBeenCalled();
  expect(fx.dispatch).not.toHaveBeenCalled();
});
