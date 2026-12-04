import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sha256HexSync } from "../src/auth-store";
import { createHub } from "../src/hub";

const root = join(import.meta.dir, "..", "..", "..", "..", "tmp", `test-${crypto.randomUUID()}`);
mkdirSync(join(root, "web"), { recursive: true });
const DEVICE_TOKEN = "t".repeat(30);
const hub = createHub({ port: 0, host: "127.0.0.1", dataDir: join(root, "data"), webRoot: join(root, "web"), deviceToken: DEVICE_TOKEN, authTimeoutMs: 500 });
afterAll(() => { hub.stop(); try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ } });

function open(path: string): Promise<{ ws: WebSocket; closed: Promise<number>; msgs: string[] }> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}${path}`);
    const msgs: string[] = [];
    let onClose: (c: number) => void = () => {};
    const closed = new Promise<number>((r) => { onClose = r; });
    ws.addEventListener("message", (e) => msgs.push(String(e.data)));
    ws.addEventListener("close", (e) => onClose(e.code));
    ws.addEventListener("open", () => res({ ws, closed, msgs }), { once: true });
    ws.addEventListener("error", () => rej(new Error("ws error")), { once: true });
  });
}

test("P17-S5 / P18-S10：连上后不发第一帧的 /ws 与 /agent 连接在超时后以 4408 关闭（不是表示凭据无效的 1008）；已鉴权连接不受影响", async () => {
  const idleBrowser = await open("/ws");
  const idleAgent = await open("/agent");
  const agent = await open("/agent");
  agent.ws.send(JSON.stringify({ t: "hello", v: 1, deviceId: "pc-" + "c".repeat(32), deviceToken: DEVICE_TOKEN, deviceKey: "2".repeat(64), accessTokenHash: sha256HexSync("tok-auth-timeout"), name: "pc", appVersion: "1.0.0" }));
  const browser = await open("/ws");
  await Bun.sleep(100);
  browser.ws.send(JSON.stringify({ t: "auth", accessToken: "tok-auth-timeout" }));

  const timeout = Bun.sleep(3000).then(() => -1);
  expect(await Promise.race([idleBrowser.closed, timeout])).toBe(4408);
  expect(await Promise.race([idleAgent.closed, Bun.sleep(3000).then(() => -1)])).toBe(4408);

  await Bun.sleep(800);
  expect(agent.ws.readyState).toBe(WebSocket.OPEN);
  expect(browser.ws.readyState).toBe(WebSocket.OPEN);
  expect(agent.msgs.some((m) => m.includes('"welcome"'))).toBe(true);
  expect(browser.msgs.some((m) => m.includes('"authed"'))).toBe(true);
  agent.ws.close(); browser.ws.close();
  const health = await fetch(`${hub.url}/healthz`);
  expect(health.status).toBe(200);
});
