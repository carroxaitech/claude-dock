import { test, expect, afterAll, beforeAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256HexSync } from "../src/auth-store";

const root = join(import.meta.dir, "..", "..", "..", "..", "tmp", `test-${crypto.randomUUID()}`);
const webRoot = join(root, "web"); const dataDir = join(root, "data");
const DEVICE_TOKEN = "s".repeat(28);
let port = 0; let base = ""; let proc: ReturnType<typeof Bun.spawn> | undefined;

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") });
  const p = s.port ?? 0; s.stop(true); return p;
}

class Client {
  ws: WebSocket; msgs: Record<string, unknown>[] = []; closeCode: number | undefined; closeReason = "";
  constructor(path: string) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    this.ws.addEventListener("message", (e) => { try { this.msgs.push(JSON.parse(String(e.data))); } catch { /* ignore */ } });
    this.ws.addEventListener("close", (e) => { this.closeCode = e.code; this.closeReason = e.reason ?? ""; });
  }
  open(): Promise<void> {
    return new Promise((res, rej) => {
      this.ws.addEventListener("open", () => res(), { once: true });
      this.ws.addEventListener("error", () => rej(new Error("ws error")), { once: true });
    });
  }
  send(o: unknown): void { this.ws.send(typeof o === "string" ? o : JSON.stringify(o)); }
  async waitFor(pred: (m: Record<string, unknown>) => boolean, ms = 3000): Promise<Record<string, unknown>> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const f = this.msgs.find(pred); if (f) return f;
      if (this.closeCode !== undefined) throw new Error(`closed ${this.closeCode}`);
      await Bun.sleep(10);
    }
    throw new Error(`timeout ${JSON.stringify(this.msgs)}`);
  }
  async waitClose(ms = 3000): Promise<number> {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (this.closeCode !== undefined) return this.closeCode; await Bun.sleep(10); }
    throw new Error("waitClose timeout");
  }
  close(): void { try { this.ws.close(); } catch { /* ignore */ } }
}
const clients: Client[] = [];
function client(path: string): Client { const c = new Client(path); clients.push(c); return c; }

beforeAll(async () => {
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(join(webRoot, "index.html"), "<html>sec</html>");
  port = freePort(); base = `http://127.0.0.1:${port}`;
  proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts")], {
    env: { ...process.env, DEVICE_TOKEN, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dataDir, WEB_ROOT: webRoot },
    stdout: "pipe", stderr: "pipe",
  });
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    try { const r = await fetch(`${base}/healthz`); if (r.ok) return; } catch { /* not ready */ }
    await Bun.sleep(100);
  }
  throw new Error("Hub 子进程未就绪");
});
afterAll(async () => {
  for (const c of clients) c.close();
  try { proc?.kill(); await proc?.exited; } catch { /* ignore */ }
  try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ }
});

test("安全回归：全部拒绝路径后进程仍存活", async () => {
  // 非法百分号编码
  for (const p of ["/%C0", "/%E0%A4%A", "/..%2f..%2fetc/passwd", "/a%00b", "/%zz"]) {
    const r = await fetch(`${base}${p}`);
    expect([400, 404]).toContain(r.status);
  }
  // 推送接口无 token 401
  expect((await fetch(`${base}/api/push/vapid`)).status).toBe(401);

  // 浏览器第一帧不是 auth
  const c1 = client("/ws"); await c1.open(); c1.send({ t: "ping" }); expect(await c1.waitClose()).toBe(1008);
  // 浏览器坏 token
  const c2 = client("/ws"); await c2.open(); c2.send({ t: "auth", accessToken: "bad" }); expect(await c2.waitClose()).toBe(1008);
  // 守护进程第一帧不是 hello
  const c3 = client("/agent"); await c3.open(); c3.send({ t: "ping" }); expect(await c3.waitClose()).toBe(1008);
  // 守护进程 DEVICE_TOKEN 错误
  const c4 = client("/agent"); await c4.open();
  c4.send({ t: "hello", v: 1, deviceId: "pc-sec", deviceToken: "x".repeat(28), deviceKey: "1".repeat(64), accessTokenHash: sha256HexSync("tok-sec"), name: "x", appVersion: "1" });
  expect(await c4.waitClose()).toBe(1008);
  // 正常 agent + 浏览器
  const agent = client("/agent"); await agent.open();
  agent.send({ t: "hello", v: 1, deviceId: "pc-sec", deviceToken: DEVICE_TOKEN, deviceKey: "1".repeat(64), accessTokenHash: sha256HexSync("tok-sec"), name: "x", appVersion: "1" });
  await agent.waitFor((m) => m.t === "welcome");
  const browser = client("/ws"); await browser.open();
  browser.send({ t: "auth", accessToken: "tok-sec" });
  await browser.waitFor((m) => m.t === "authed");
  // 设备密钥错误冒用同一 deviceId -> 4003
  const c5 = client("/agent"); await c5.open();
  c5.send({ t: "hello", v: 1, deviceId: "pc-sec", deviceToken: DEVICE_TOKEN, deviceKey: "9".repeat(64), accessTokenHash: sha256HexSync("tok-sec"), name: "x", appVersion: "1" });
  expect(await c5.waitClose()).toBe(4003);
  // 超大帧丢弃后仍可 ping
  agent.send("x".repeat(1024 * 1024 + 5));
  await Bun.sleep(80);
  agent.send({ t: "ping" }); await agent.waitFor((m) => m.t === "pong");
  // 畸形 JSON 连发达到上限 4400
  const c6 = client("/ws"); await c6.open(); c6.send({ t: "auth", accessToken: "tok-sec" });
  await c6.waitFor((m) => m.t === "authed");
  for (let i = 0; i < 22; i++) c6.send("{not json");
  expect(await c6.waitClose()).toBe(4400);
  // 未知传输类型同样计入格式错误且不崩溃（先只发 1 次，不关闭）
  browser.send({ t: "unknown-kind" });
  await Bun.sleep(80);
  browser.send({ t: "ping" }); await browser.waitFor((m) => m.t === "pong");
  // 最终存活
  const health = await fetch(`${base}/healthz`);
  expect(health.status).toBe(200);
  expect(proc?.exitCode).toBeNull();
});
