import { test, expect, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claimLocalServer, createLocalServer, probeDaemon } from "../src/daemon/local-server";
import { APP_VERSION } from "../src/main-shared";
import { ensureLocal, saveLocal } from "../src/identity";
import { tmpDir, cleanupDir } from "./util";

const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));
function home(): string { const d = tmpDir("daemon-local"); dirs.push(d); return d; }

test("单实例：已有实例时 claim 返回 alreadyRunning，secret 错误 403", async () => {
  const h = home();
  const local = ensureLocal(h);
  const first = await claimLocalServer(h, { getHealth: () => ({ hub: "connecting", sessions: 0 }) });
  expect(first.alreadyRunning).toBe(false);
  if (first.alreadyRunning) return;
  try {
    expect(await probeDaemon(h)).toBe(true);
    const second = await claimLocalServer(h, { getHealth: () => ({ hub: "connecting", sessions: 0 }) });
    expect(second.alreadyRunning).toBe(true);
    const bad = await fetch(`${first.url}/local/health`, { headers: { "x-cd-secret": "0".repeat(64) } });
    expect(bad.status).toBe(403);
    const good = await fetch(`${first.url}/local/health`, { headers: { "x-cd-secret": local.secret } });
    expect(good.status).toBe(200);
    const body = (await good.json()) as { ok: boolean; version: string; pid: number };
    expect(body.ok).toBe(true); expect(body.version).toBe(APP_VERSION); expect(body.pid).toBe(process.pid);
    const pty = await fetch(`${first.url}/local/test/pty-write`, { method: "POST", headers: { "x-cd-secret": local.secret, "content-type": "application/json" }, body: JSON.stringify({ sessionId: "x", data: "1" }) });
    expect(pty.status).toBe(404);
  } finally { first.stop(); }
});

test("端口被占用时迁移到新端口并更新 local.json", async () => {
  const h = home();
  const blocker = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("block") });
  const occupied = blocker.port!;
  saveLocal(h, { port: occupied, secret: "a".repeat(64) });
  // occupied 端口 health 不通（blocker 返回非 health），claim 应监听并迁移
  const handle = createLocalServer({ secret: "a".repeat(64), preferredPort: occupied, handlers: { getHealth: () => ({ hub: "connecting", sessions: 0 }) } });
  try {
    expect(handle.port).not.toBe(occupied);
    const r = await fetch(`${handle.url}/local/health`, { headers: { "x-cd-secret": "a".repeat(64) } });
    expect(r.status).toBe(200);
  } finally { handle.stop(); blocker.stop(true); }
  // claim 路径写入新端口
  const h2 = home();
  const blocker2 = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("block") });
  saveLocal(h2, { port: blocker2.port!, secret: "b".repeat(64) });
  const claimed = await claimLocalServer(h2, { getHealth: () => ({ hub: "connecting", sessions: 0 }) });
  expect(claimed.alreadyRunning).toBe(false);
  if (!claimed.alreadyRunning) {
    try {
      expect(claimed.port).not.toBe(blocker2.port);
      const saved = JSON.parse(readFileSync(join(h2, "state", "local.json"), "utf8")) as { port: number };
      expect(saved.port).toBe(claimed.port);
    } finally { claimed.stop(); }
  }
  blocker2.stop(true);
});
