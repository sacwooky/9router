import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({
  send: vi.fn(async () => ({ severity: "healthy" })),
  lookup: vi.fn(async () => ({ id: "fixture", isActive: true })),
  normal: vi.fn(),
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: fx.lookup }));
vi.mock("@/sse/services/localDispatch.mjs", () => ({ dispatch: fx.send }));
vi.mock("@/sse/services/auth.js", () => ({ getProviderCredentials: fx.normal }));
vi.mock("open-sse/translator/index.js", async importOriginal => ({
  ...await importOriginal(), initTranslators: () => {},
}));
const { POST } = await import("../../src/app/api/v1/chat/completions/route.js");
const { handleChat } = await import("../../src/sse/handlers/chat.js");
afterEach(() => vi.unstubAllEnvs());
it("only admits the exact direct endpoint and never consults ordinary providers", async () => {
  vi.stubEnv("LOCAL_JOBS", "1");
  vi.stubEnv("LOCAL_FLEET_ID_SHA256", createHash("sha256").update("fixture").digest("hex"));
  vi.stubEnv("LOCAL_VANTAGE_ID_SHA256", "a".repeat(64));
  const input = { source: "fleet", ok: 2, failed: 0, overdue: 0, unknown: 0, receipt: "e".repeat(32) };
  const content = "Return only JSON with key severity. Use incident if failed is positive, else delayed if overdue is positive, else unverified if unknown is positive, else healthy.\n" + JSON.stringify(input);
  const body = JSON.stringify({ model: "fxq4/Qwen4-35B-A3B", messages: [{ role: "user", content }] });
  const invoke = () => new Request("http://localhost/v1/chat/completions", {
    method: "POST", body, headers: { authorization: "Bearer fixture", "content-type": "application/json" },
  });
  expect((await handleChat(invoke())).status).toBe(403);
  expect((await POST(invoke())).status).toBe(200);
  fx.lookup.mockResolvedValueOnce({ id: "foreign", isActive: true });
  expect((await POST(invoke())).status).toBe(403);
  vi.stubEnv("LOCAL_JOBS", "0");
  expect((await POST(invoke())).status).toBe(403);
  expect(fx.send).toHaveBeenCalledTimes(1);
  expect(fx.normal).not.toHaveBeenCalled();
});
