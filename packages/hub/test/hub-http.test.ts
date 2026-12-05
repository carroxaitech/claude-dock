import { test, expect, afterAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_VERSION } from "@claudedock/shared";
import { createHub } from "../src/hub";

const root = join(import.meta.dir, "..", "..", "..", "..", "tmp", `test-${crypto.randomUUID()}`);
const webRoot = join(root, "web"); const dataDir = join(root, "data");
mkdirSync(join(webRoot, "assets"), { recursive: true });
writeFileSync(join(webRoot, "index.html"), "<html>claudedock</html>");
writeFileSync(join(webRoot, "assets", "app.js"), "console.log(1)");
const hub = createHub({ port: 0, host: "127.0.0.1", dataDir, webRoot, deviceToken: "d".repeat(24) });
afterAll(() => { hub.stop(); try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ } });

test("healthz 与安全头", async () => {
  const r = await fetch(`${hub.url}/healthz`);
  expect(r.status).toBe(200);
  const body = await r.json() as { ok: boolean; version: string };
  expect(body.ok).toBe(true); expect(body.version).toBe(APP_VERSION);
  expect(r.headers.get("x-content-type-options")).toBe("nosniff");
  expect(r.headers.get("referrer-policy")).toBe("no-referrer");
});
test("非法路径不崩溃", async () => {
  for (const p of ["/%C0", "/%E0%A4%A", "/..%2f..%2fetc/passwd", "/a%00b"]) {
    const r = await fetch(`${hub.url}${p}`);
    expect([400, 404]).toContain(r.status);
  }
  const ok = await fetch(`${hub.url}/healthz`);
  expect(ok.status).toBe(200);
});
test("SPA 回退与 assets 缓存", async () => {
  const spa = await fetch(`${hub.url}/sessions/abc`);
  expect(spa.status).toBe(200);
  expect(await spa.text()).toContain("claudedock");
  const asset = await fetch(`${hub.url}/assets/app.js`);
  expect(asset.headers.get("cache-control")).toContain("immutable");
  const miss = await fetch(`${hub.url}/nope.js`);
  expect(miss.status).toBe(404);
});
test("P17-S1：首页与 sw.js 带 no-cache（发布新版后能更新）", async () => {
  writeFileSync(join(webRoot, "sw.js"), "/* sw */");
  for (const p of ["/", "/index.html", "/sessions/abc", "/sw.js"]) {
    const r = await fetch(`${hub.url}${p}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-cache");
  }
});
test("DEVICE_TOKEN 缺失时 createHub 抛错且主进程退出码 2", async () => {
  expect(() => createHub({ port: 0, host: "127.0.0.1", dataDir, webRoot, deviceToken: "" })).toThrow();
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts")], {
    env: { ...process.env, DEVICE_TOKEN: "", PORT: "0", DATA_DIR: join(root, "d2") },
    stdout: "pipe", stderr: "pipe",
  });
  expect(await proc.exited).toBe(2);
});
