import { test, expect, afterAll } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AuthStore, sha256HexSync } from "../src/auth-store";

const root = join(import.meta.dir, "..", "..", "..", "..", "tmp", `test-${crypto.randomUUID()}`);
const dir = join(root, "data");
afterAll(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* ignore */ } });

const key1 = "1".repeat(64); const keyBad = "2".repeat(64);
const hashA = sha256HexSync("token-a"); const hashB = sha256HexSync("token-b");

test("首次绑定、密钥错误、token 解析与轮换", async () => {
  const s = new AuthStore(dir); s.load();
  expect((await s.bindDevice({ deviceId: "pc-1", deviceKey: key1, accessTokenHash: hashA, name: "n1" })).ok).toBe(true);
  expect(await s.bindDevice({ deviceId: "pc-1", deviceKey: keyBad, accessTokenHash: hashA, name: "n1" }))
    .toEqual({ ok: false, code: "device_key_mismatch" });
  expect(await s.bindDevice({ deviceId: "pc-1", deviceKey: "", accessTokenHash: hashA, name: "n1" }))
    .toEqual({ ok: false, code: "device_key_mismatch" });
  expect(s.resolveAccessToken("token-a")).toBe("pc-1");
  expect(s.resolveAccessToken("nope")).toBeUndefined();
  const rot = await s.bindDevice({ deviceId: "pc-1", deviceKey: key1, accessTokenHash: hashB, name: "n1" });
  expect(rot).toEqual({ ok: true, accessTokenChanged: true });
  expect(s.resolveAccessToken("token-a")).toBeUndefined();
  expect(s.resolveAccessToken("token-b")).toBe("pc-1");
});

test("同一哈希不能属于两个设备；重启后一致；只允许字段", async () => {
  const s = new AuthStore(dir); s.load();
  await s.bindDevice({ deviceId: "pc-2", deviceKey: key1, accessTokenHash: hashB, name: "n2" });
  expect(s.resolveAccessToken("token-b")).toBe("pc-2");
  const raw = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")) as Record<string, unknown>;
  expect(Object.keys(raw).sort()).toEqual(["devices", "push", "version"]);
  for (const rec of Object.values(raw.devices as Record<string, Record<string, unknown>>)) {
    expect(Object.keys(rec).sort()).toEqual(["accessTokenHash", "deviceKeyHash", "name", "updatedAt"]);
  }
  const vapid = await s.getVapid();
  expect(vapid.publicKey.length).toBeGreaterThan(10);
  await s.addPush("pc-1", { endpoint: "https://push.example.com/x", keys: { p256dh: "p", auth: "a" } });
  expect(s.listPush("pc-1").length).toBe(1);
  await s.removePush("pc-1", "https://push.example.com/x");
  expect(s.listPush("pc-1").length).toBe(0);
  // 重新 load
  const s2 = new AuthStore(dir); const data = s2.load();
  expect(data.devices["pc-1"]?.name).toBe("n1");
  expect(data.vapid?.publicKey).toBe(vapid.publicKey);
  const raw2 = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")) as Record<string, unknown>;
  expect(Object.keys(raw2).sort()).toEqual(["devices", "push", "vapid", "version"]);
  for (const rec of Object.values(raw2.devices as Record<string, Record<string, unknown>>)) {
    expect(Object.keys(rec).sort()).toEqual(["accessTokenHash", "deviceKeyHash", "name", "updatedAt"]);
  }
  expect(existsSync(join(dir, "auth.json.tmp"))).toBe(false);
});
