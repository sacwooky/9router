import { afterEach, describe, expect, it, vi } from "vitest";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { detectFormatByEndpoint } from "../../open-sse/translator/formats.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";

vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...await importOriginal(),
  proxyAwareFetch: vi.fn(),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const modelId = "DeepSeek-V4.1-Flash-1214";
const baseUrl = "http://127.0.0.1:18083/v1";

afterEach(() => vi.clearAllMocks());

async function send(settings, {
  provider = "openai-compatible-chat-fixture",
  prefix = "localds",
  model = modelId,
  endpoint = "/v1/messages",
  apiType = "chat",
  providerThinking,
} = {}) {
  proxyAwareFetch.mockResolvedValueOnce(Response.json({
    id: "chatcmpl-fixture",
    object: "chat.completion",
    model: modelId,
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }));
  const body = {
    model: `${prefix}/${model}`,
    messages: [{ role: "user", content: [{ type: "text", text: "Say ok" }] }],
    stream: false,
    max_tokens: 16,
    ...settings,
  };
  const result = await handleChatCore({
    body,
    modelInfo: { provider, model },
    credentials: { apiKey: "fixture", providerSpecificData: { prefix, apiType, baseUrl } },
    clientRawRequest: { endpoint, body, headers: {} },
    sourceFormatOverride: detectFormatByEndpoint(endpoint, body),
    providerThinking,
  });
  expect(result.success).toBe(true);
  expect(proxyAwareFetch).toHaveBeenCalledOnce();
  const [url, request] = proxyAwareFetch.mock.calls[0];
  return { url, payload: JSON.parse(request.body) };
}

describe("localds thinking on /v1/messages", () => {
  it.each([
    ["reasoning effort none", { reasoning_effort: "none" }],
    ["reasoning effort off", { reasoning_effort: "off" }],
    ["thinking disabled", { thinking: { type: "disabled" } }],
    ["output_config effort none", { output_config: { effort: "none" } }],
    ["template off", { chat_template_kwargs: { enable_thinking: false } }],
  ])("sends the door's explicit off setting for %s", async (_name, settings) => {
    const { url, payload } = await send(settings);
    expect(url).toBe(`${baseUrl}/chat/completions`);
    expect(payload).toMatchObject({ model: modelId, reasoning_effort: "none" });
    expect(payload).not.toHaveProperty("thinking");
  });

  it("honors a client model suffix that requests off", async () => {
    const { payload } = await send({}, { model: `${modelId}(off)` });
    expect(payload).toMatchObject({ model: modelId, reasoning_effort: "none" });
    expect(payload).not.toHaveProperty("thinking");
  });

  it("keeps the default when the client omits thinking settings", async () => {
    const { payload } = await send({});
    expect(payload).not.toHaveProperty("thinking");
    expect(payload).not.toHaveProperty("reasoning_effort");
  });

  it("keeps the default when the template flag is true", async () => {
    const { payload } = await send({ chat_template_kwargs: { enable_thinking: true } });
    expect(payload).not.toHaveProperty("thinking");
    expect(payload).not.toHaveProperty("reasoning_effort");
  });

  it("sends off on a follow-up tool turn and retains the tool exchange", async () => {
    const { payload } = await send({
      reasoning_effort: "none",
      messages: [
        { role: "user", content: "Check status." },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_status", name: "status", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_status", content: "ok" }] },
      ],
    });
    expect(payload.reasoning_effort).toBe("none");
    expect(payload.messages).toMatchObject([
      { role: "user", content: "Check status." },
      { role: "assistant", tool_calls: [{ id: "toolu_status" }] },
      { role: "tool", tool_call_id: "toolu_status", content: "ok" },
    ]);
  });

  it("preserves the Responses wire shape when the node uses that API", async () => {
    const { url, payload } = await send({ reasoning_effort: "none" }, { apiType: "responses" });
    expect(url).toBe(`${baseUrl}/responses`);
    expect(payload).not.toHaveProperty("reasoning_effort");
  });

  it.each([
    ["max", { output_config: { effort: "max" } }, {}],
    ["max plus template off", { reasoning_effort: "max", chat_template_kwargs: { enable_thinking: false } }, {}],
    ["suffix max over body none", { reasoning_effort: "none" }, { model: `${modelId}(max)` }],
  ])("keeps the existing enabled wire shape for %s", async (_name, settings, options) => {
    const { payload } = await send(settings, options);
    expect(payload).toMatchObject({ thinking: { type: "enabled" }, reasoning_effort: "max" });
  });

  it.each([
    ["another compatible node", { prefix: "other" }],
    ["another DeepSeek model", { model: "DeepSeek-V4.1-Flash-1215" }],
    ["the OpenAI client route", { endpoint: "/v1/chat/completions" }],
    ["a provider that is not an OpenAI-compatible node", { provider: "openai" }],
    ["a provider-level default", { providerThinking: { mode: "off" } }],
  ])("keeps the existing disabled wire shape for %s", async (_name, options) => {
    const settings = options.providerThinking ? {} : { reasoning_effort: "none" };
    const { payload } = await send(settings, options);
    expect(payload.thinking).toEqual({ type: "disabled" });
    expect(payload).not.toHaveProperty("reasoning_effort");
  });
});
