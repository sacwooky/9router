import { request } from "node:http";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { routes } from "./localJobs.mjs";

function postOrInspect(host, port, signal, data, maxReply = 65536) {
  return new Promise((resolve, reject) => {
    const req = request({ host, port, signal, agent: false,
      method: data ? "POST" : "GET", path: data ? "/v1/chat/completions" : "/slots",
      headers: data ? { "content-type": "application/json" } : {} }, res => {
      const chunks = [];
      let size = 0;
      res.on("error", reject);
      res.on("data", b => {
        size += b.length;
        if (size > maxReply) res.destroy(new Error("oversize"));
        else chunks.push(b);
      });
      res.on("end", () => {
        try {
          if (res.statusCode !== 200 || !res.complete)
            throw Object.assign(Error("upstream"), { code: res.complete && res.statusCode });
          resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
        } catch (e) { reject(e); }
      });
    });
    const timer = setTimeout(() => req.destroy(Object.assign(Error("connect"), { code: "CONNECT_TIMEOUT" })), 5000);
    req.on("socket", s => s.once("connect", () => clearTimeout(timer)));
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end(data ? JSON.stringify(data) : undefined);
  });
}

async function audit(dir, meta, status, start) {
  const slot = Math.floor(start / 3600000) % 168;
  const tmp = dir + "/" + randomUUID();
  const fd = await open(tmp, "wx", 0o600);
  try {
    await fd.writeFile(JSON.stringify({ ...meta, status, start, elapsed: Date.now() - start }));
    await fd.sync();
  } finally { await fd.close(); }
  await rename(tmp, dir + "/" + slot + "-" + meta.source + "-" + meta.device + ".json");
  const parent = await open(dir, "r");
  try { await parent.sync(); } finally { await parent.close(); }
}

// Use a single private host volume shared by workers. Never guess that a lock is stale.
export async function dispatch(meta, payload, answer, dir = "/var/lib/router-local-jobs",
                               send = postOrInspect, host = process.env[routes[meta.device]?.hostEnv]) {
  const route = routes[meta.device];
  if (!route || !/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(host) ||
      host.split(".").some(n => String(Number(n)) !== n || Number(n) > 255)) return null;
  const state = await lstat(dir);
  if (!state.isDirectory() || state.uid !== process.getuid() || (state.mode & 0o777) !== 0o700) return null;
  const start = Date.now();
  const lock = dir + "/" + meta.device + ".lock";
  let fd;
  try { fd = await open(lock, "wx", 0o600); }
  catch { return null; }
  let release = false;
  try {
    await fd.writeFile(meta.receipt);
    await fd.sync();
    await audit(dir, meta, "started", start);
    const signal = AbortSignal.timeout(route.timeout);
    if (route.slotContext !== null) {
      const slots = await send(host, route.port, signal);
      if (!Array.isArray(slots) || slots.length !== 1 || slots[0].is_processing !== false ||
          slots[0].n_ctx !== route.slotContext) throw Error("slot");
    }
    const result = await send(host, route.port, signal, payload, route.maxReply);
    release = true;
    const c = result.choices?.[0], m = c?.message;
    if (result.model !== payload.model || !Array.isArray(result.choices) || result.choices.length !== 1 ||
        c.finish_reason !== "stop" || m?.role !== "assistant" ||
        ((route.emptyTools ? m.tool_calls != null : m.tool_calls) &&
          !(route.emptyTools && Array.isArray(m.tool_calls) && m.tool_calls.length === 0)) ||
        (!route.reasoning && (m.reasoning || m.reasoning_content)) || typeof m.content !== "string" || Buffer.byteLength(m.content) > 256 ||
        !/^\s*\{\s*"[a-z]+"\s*:\s*"[a-z]+"\s*\}\s*$/.test(m.content)) throw Error("output");
    const actual = JSON.parse(m.content);
    if (JSON.stringify(actual) !== JSON.stringify(answer)) throw Error("mismatch");
    await audit(dir, meta, "verified", start);
    return actual;
  } catch (e) {
    if (route.refusals?.includes(e.code)) release = true;
    await audit(dir, meta, "unavailable", start);
    return null;
  } finally {
    await fd.close();
    if (release) await unlink(lock);
  }
}
