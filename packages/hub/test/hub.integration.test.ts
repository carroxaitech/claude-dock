import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256HexSync } from "../src/auth-store";
import { createHub, type HubHandle } from "../src/hub";

const root = join(import.meta.dir, "..", "..", "..", "..", "tmp", `test-${crypto.randomUUID()}`);
const webRoot = join(root, "web"); const dataDir = join(root, "data");
mkdirSync(webRoot, { recursive: true });
writeFileSync(join(webRoot, "index.html"), "<html>ok</html>");
const DEVICE_TOKEN = "d".repeat(28);
let hub: HubHandle;
afterAll(() => { hub?.stop(); try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ } });

class Client {
  ws: WebSocket; msgs: Record<string, unknown>[] = []; closeCode: number | undefined; closeReason = "";
  constructor(url: string) {
    this.ws = new WebSocket(url);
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
      if (this.closeCode !== undefined) throw new Error(`closed ${this.closeCode} ${this.closeReason}; msgs=${JSON.stringify(this.msgs)}`);
      await Bun.sleep(10);
    }
    throw new Error(`timeout; msgs=${JSON.stringify(this.msgs)}`);
  }
  async waitClose(ms = 3000): Promise<number> {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (this.closeCode !== undefined) return this.closeCode; await Bun.sleep(10); }
    throw new Error("waitClose timeout");
  }
  async expectNone(pred: (m: Record<string, unknown>) => boolean, ms = 250): Promise<void> {
    await Bun.sleep(ms);
    expect(this.msgs.find(pred)).toBeUndefined();
  }
  close(): void { try { this.ws.close(); } catch { /* ignore */ } }
}

const clients: Client[] = [];
function client(path: string): Client { const c = new Client(`ws://127.0.0.1:${hub.port}${path}`); clients.push(c); return c; }
async function agentHello(c: Client, deviceId: string, token: string, key = "1".repeat(64)): Promise<void> {
  await c.open();
  c.send({ t: "hello", v: 1, deviceId, deviceToken: DEVICE_TOKEN, deviceKey: key, accessTokenHash: sha256HexSync(token), name: deviceId, appVersion: "1.0.0" });
  await c.waitFor((m) => m.t === "welcome");
}
async function browserAuth(c: Client, token: string): Promise<string> {
  await c.open();
  c.send({ t: "auth", accessToken: token });
  const m = await c.waitFor((x) => x.t === "authed");
  return String(m.browser);
}

test("WS 路由全集", async () => {
  const frames: string[] = [];
  hub = createHub({
    port: 0, host: "127.0.0.1", dataDir, webRoot, deviceToken: DEVICE_TOKEN,
    onFrame: (_d, _k, data) => frames.push(data),
  });
  // 6 DEVICE_TOKEN 错误 -> 1008
  const badToken = client("/agent"); await badToken.open();
  badToken.send({ t: "hello", v: 1, deviceId: "pc-bad", deviceToken: "x".repeat(28), deviceKey: "1".repeat(64), accessTokenHash: sha256HexSync("tok-bad"), name: "x", appVersion: "1" });
  expect(await badToken.waitClose()).toBe(1008); badToken.close();
  // 7 浏览器没先 auth -> 1008
  const noAuth = client("/ws"); await noAuth.open(); noAuth.send({ t: "ping" });
  expect(await noAuth.waitClose()).toBe(1008); noAuth.close();
  const agentNoHello = client("/agent"); await agentNoHello.open(); agentNoHello.send({ t: "ping" });
  expect(await agentNoHello.waitClose()).toBe(1008); agentNoHello.close();

  // 两设备
  const a1 = client("/agent"); await agentHello(a1, "pc-1", "token-1");
  const a2 = client("/agent"); await agentHello(a2, "pc-2", "token-2");
  const b1 = client("/ws"); const b1Id = await browserAuth(b1, "token-1");
  const b2 = client("/ws"); const b2Id = await browserAuth(b2, "token-2");
  expect(b1Id).not.toBe(b2Id);
  // 9 presence join + 10 在线广播（b 新连接在 agent 已在线时 authed.deviceOnline）
  await a1.waitFor((m) => m.t === "presence" && m.state === "join" && m.browser === b1Id);
  // b1 上线后新浏览器应看到 deviceOnline true（已在 authed）
  // 2 浏览器数据只到自己设备守护进程
  b1.send({ t: "to_agent", data: "probe-browser-1" });
  const got = await a1.waitFor((m) => m.t === "from_browser");
  expect(got.data).toBe("probe-browser-1"); expect(got.from).toBe(b1Id);
  await a2.expectNone((m) => m.t === "from_browser");
  // 定向 to_browser
  a1.send({ t: "to_browser", to: b1Id, data: "probe-agent-1" });
  const fb = await b1.waitFor((m) => m.t === "from_agent");
  expect(fb.data).toBe("probe-agent-1");
  await b2.expectNone((m) => m.t === "from_agent");
  // 3 定向不能发其他设备
  a1.send({ t: "to_browser", to: b2Id, data: "probe-cross" });
  await b2.expectNone((m) => m.data === "probe-cross");
  // 广播 *
  a2.send({ t: "to_browser", to: "*", data: "probe-bcast-2" });
  expect((await b2.waitFor((m) => m.t === "from_agent")).data).toBe("probe-bcast-2");
  await b1.expectNone((m) => m.data === "probe-bcast-2");
  // 5 设备密钥错误 4003
  const badKey = client("/agent"); await badKey.open();
  badKey.send({ t: "hello", v: 1, deviceId: "pc-1", deviceToken: DEVICE_TOKEN, deviceKey: "9".repeat(64), accessTokenHash: sha256HexSync("token-1"), name: "x", appVersion: "1" });
  expect(await badKey.waitClose()).toBe(4003); badKey.close();
  // 8 超大帧丢弃且存活
  a1.send("x".repeat(1024 * 1024 + 10));
  await Bun.sleep(100);
  const health = await fetch(`${hub.url}/healthz`); expect(health.status).toBe(200);
  a1.send({ t: "ping" }); await a1.waitFor((m) => m.t === "pong");
  // 9 presence leave
  const bTmp = client("/ws"); const bTmpId = await browserAuth(bTmp, "token-1");
  await a1.waitFor((m) => m.t === "presence" && m.browser === bTmpId && m.state === "join");
  bTmp.close();
  await a1.waitFor((m) => m.t === "presence" && m.browser === bTmpId && m.state === "leave");
  // 10 离线广播：a2 关闭后 b2 收到 device online false
  a2.close();
  await b2.waitFor((m) => m.t === "device" && m.online === false);
  // 4 守护进程替换 4009（a1b 替换 a1 需同密钥同 token）
  const a1b = client("/agent"); await agentHello(a1b, "pc-1", "token-1");
  expect(await a1.waitClose()).toBe(4009);
  clients.push(a1b);
  // 12 访问链接轮换：新 hello 用新 token 哈希，旧浏览器 1008 token_rotated，其他设备不受影响
  // 先让 pc-2 重新在线以便对照
  const a2b = client("/agent"); await agentHello(a2b, "pc-2", "token-2"); clients.push(a2b);
  const a1c = client("/agent"); await agentHello(a1c, "pc-1", "token-1-new"); clients.push(a1c);
  const code = await b1.waitClose(); expect(code).toBe(1008); expect(b1.closeReason).toContain("token_rotated");
  expect(b2.closeCode).toBeUndefined();
  // 旧 token auth 被拒
  const oldBrowser = client("/ws"); await oldBrowser.open(); oldBrowser.send({ t: "auth", accessToken: "token-1" });
  expect(await oldBrowser.waitClose()).toBe(1008); oldBrowser.close();
  // 新 token 可以
  const bNew = client("/ws"); await browserAuth(bNew, "token-1-new"); clients.push(bNew);
  // 11 不落盘：数据目录只有 auth.json，且探测串不出现
  const files = readdirSync(dataDir);
  expect(files).toEqual(["auth.json"]);
  const content = readFileSync(join(dataDir, "auth.json"), "utf8");
  for (const probe of ["probe-browser-1", "probe-agent-1", "probe-cross", "probe-bcast-2"]) {
    expect(content).not.toContain(probe);
    expect(frames.join("\n")).toContain(probe); // onFrame 确实收到转发数据（仅测试钩子）
  }
  expect(existsSync(join(dataDir, "auth.json"))).toBe(true);
  for (const c of clients) c.close();
  a1b.close(); a1c.close(); a2b.close(); bNew.close();
});
