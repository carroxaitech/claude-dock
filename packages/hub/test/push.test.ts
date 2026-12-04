import { test, expect, afterAll } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256HexSync } from "../src/auth-store";
import { createHub, type HubHandle } from "../src/hub";
import { buildPushRequest, createPushService, PUSH_TEXT } from "../src/push";

const root = join(import.meta.dir, "..", "..", "..", "..", "tmp", `test-${crypto.randomUUID()}`);
const webRoot = join(root, "web"); const dataDir = join(root, "data");
mkdirSync(webRoot, { recursive: true });
writeFileSync(join(webRoot, "index.html"), "<html>ok</html>");
let hub: HubHandle;
afterAll(() => { hub?.stop(); try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ } });

const fakeSub = {
  endpoint: "https://push.example.com/abc",
  keys: { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTQZMqHH6r4Tts7J_aSIgg" },
};

test("generateRequestDetails 可生成加密载荷（不实际发送）", async () => {
  hub = createHub({ port: 0, host: "127.0.0.1", dataDir, webRoot, deviceToken: "d".repeat(28) });
  await hub.authStore.bindDevice({ deviceId: "pc-1", deviceKey: "1".repeat(64), accessTokenHash: sha256HexSync("token-1"), name: "n" });
  const vapid = await hub.authStore.getVapid();
  const details = buildPushRequest(fakeSub, JSON.stringify({ title: PUSH_TEXT.decision, body: PUSH_TEXT.decision, tag: "t", url: "/" }), vapid, "https://example.com");
  expect(details.method).toBe("POST");
  expect(details.endpoint).toBe(fakeSub.endpoint);
  expect(details.body).toBeTruthy();
  expect(details.headers["Content-Encoding"]).toBe("aes128gcm");
});

test("推送 HTTP 鉴权、订阅写入删除、410 清理与文案", async () => {
  const noAuth = await fetch(`${hub.url}/api/push/vapid`);
  expect(noAuth.status).toBe(401);
  const headers = { Authorization: "Bearer token-1", "Content-Type": "application/json" };
  const vapidRes = await fetch(`${hub.url}/api/push/vapid`, { headers });
  expect(vapidRes.status).toBe(200);
  expect(((await vapidRes.json()) as { publicKey: string }).publicKey.length).toBeGreaterThan(10);
  const subRes = await fetch(`${hub.url}/api/push/subscribe`, { method: "POST", headers, body: JSON.stringify({ subscription: fakeSub }) });
  expect(subRes.status).toBe(200);
  expect(hub.authStore.listPush("pc-1").length).toBe(1);

  // 注入 sender 验证 payload 文案与 410 清理
  const sent: string[] = [];
  const svc = createPushService(hub.authStore, {
    sender: async (_s, payload) => { sent.push(payload); const e = new Error("gone") as Error & { statusCode?: number }; e.statusCode = 410; throw e; },
  });
  await svc.sendPush("pc-1", "decision", "tag-1");
  expect(sent.length).toBe(1);
  const payload = JSON.parse(sent[0]!) as { title: string; tag: string; url: string };
  expect(payload.title).toBe("Claude 需要你确认");
  expect(payload.tag).toBe("tag-1"); expect(payload.url).toBe("/");
  expect(hub.authStore.listPush("pc-1").length).toBe(0);

  // 重新订阅后经 HTTP 删除
  await fetch(`${hub.url}/api/push/subscribe`, { method: "POST", headers, body: JSON.stringify({ subscription: fakeSub }) });
  expect(hub.authStore.listPush("pc-1").length).toBe(1);
  const un = await fetch(`${hub.url}/api/push/unsubscribe`, { method: "POST", headers, body: JSON.stringify({ endpoint: fakeSub.endpoint }) });
  expect(un.status).toBe(200);
  expect(hub.authStore.listPush("pc-1").length).toBe(0);
  const bad = await fetch(`${hub.url}/api/push/subscribe`, { method: "POST", headers, body: JSON.stringify({ subscription: { endpoint: "x" } }) });
  expect(bad.status).toBe(400);
});
