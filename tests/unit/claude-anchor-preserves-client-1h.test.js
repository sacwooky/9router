// A client's 1h message marker must survive re-anchoring (5m default otherwise).
import { describe, it, expect } from "vitest";
import { anchorClaudeCache } from "../../open-sse/translator/formats/claude.js";

const text = (t, extra = {}) => ({ type: "text", text: t, ...extra });
const body = (ttl) => ({
  system: [text("s")],
  tools: [{ name: "t", description: "d", input_schema: {} }],
  messages: [
    { role: "user", content: [text("u1")] },
    { role: "assistant", content: [text("a1", { cache_control: { type: "ephemeral", ...(ttl ? { ttl } : {}) } })] },
    { role: "user", content: [text("q")] },
  ],
});
const tail = (b) => b.messages[1].content[0].cache_control;

describe("anchorClaudeCache tail TTL", () => {
  it("keeps 1h when the client used 1h on a message", () => {
    expect(tail(anchorClaudeCache(body("1h")))).toEqual({ type: "ephemeral", ttl: "1h" });
  });
  it("keeps the 5m default when the client used none", () => {
    expect(tail(anchorClaudeCache(body()))).toEqual({ type: "ephemeral" });
  });
  it("head anchors stay 1h", () => {
    const o = anchorClaudeCache(body("1h"));
    expect(o.system[0].cache_control.ttl).toBe("1h");
    expect(o.tools[0].cache_control.ttl).toBe("1h");
  });
});
