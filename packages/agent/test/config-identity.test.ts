import { test, expect, afterAll } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, parseConfig, ConfigError, buildAccessUrl, writeAccessUrl, DEFAULT_CONFIG } from "../src/config";
import { ensureIdentity, rotateIdentity, ensureLocal } from "../src/identity";
import { tmpDir, cleanupDir } from "./util";

const dir = tmpDir("p4s2");
afterAll(() => cleanupDir(dir));
const FP = "a".repeat(64);

test("首次生成完整身份，再次不变", () => {
  const id1 = ensureIdentity(dir, { fingerprint: FP });
  expect(id1.deviceId).toMatch(/^pc-[0-9a-f]{32}$/);
  expect(id1.deviceKey).toMatch(/^[0-9a-f]{64}$/);
  expect(id1.accessToken).toMatch(/^[0-9a-f]{64}$/);
  expect(id1.fingerprint).toBe(FP);
  const id2 = ensureIdentity(dir, { fingerprint: FP });
  expect(id2).toEqual(id1);
});

test("指纹变化重新生成全部；只删 accessToken 只补该字段；非法字段补发", () => {
  const before = ensureIdentity(dir, { fingerprint: FP });
  const changed = ensureIdentity(dir, { fingerprint: "b".repeat(64) });
  expect(changed.deviceId).not.toBe(before.deviceId);
  expect(changed.accessToken).not.toBe(before.accessToken);
  // 回到 FP 并删 accessToken
  const base = ensureIdentity(dir, { fingerprint: FP });
  const file = join(dir, "state", "identity.json");
  const raw = JSON.parse(readFileSync(file, "utf8")); delete raw.accessToken;
  writeFileSync(file, JSON.stringify(raw));
  const fixed = ensureIdentity(dir, { fingerprint: FP });
  expect(fixed.deviceId).toBe(base.deviceId);
  expect(fixed.deviceKey).toBe(base.deviceKey);
  expect(fixed.accessToken).toMatch(/^[0-9a-f]{64}$/);
  expect(fixed.accessToken).not.toBe(base.accessToken);
  const raw2 = JSON.parse(readFileSync(file, "utf8")); raw2.deviceKey = "bad";
  writeFileSync(file, JSON.stringify(raw2));
  const fixed2 = ensureIdentity(dir, { fingerprint: FP });
  expect(fixed2.deviceKey).not.toBe("bad");
  expect(fixed2.deviceId).toBe(base.deviceId);
});

test("rotate 只换 accessToken 与 e2eKey；local 生成", () => {
  const before = ensureIdentity(dir, { fingerprint: FP });
  const rot = rotateIdentity(dir, { fingerprint: FP });
  expect(rot.deviceId).toBe(before.deviceId);
  expect(rot.deviceKey).toBe(before.deviceKey);
  expect(rot.accessToken).not.toBe(before.accessToken);
  expect(rot.e2eKey).not.toBe(before.e2eKey);
  const local = ensureLocal(dir);
  expect(local.port).toBe(0);
  expect(local.secret).toMatch(/^[0-9a-f]{64}$/);
  expect(ensureLocal(dir)).toEqual(local);
});

test("access-url 推导 https/http 与 k", () => {
  expect(buildAccessUrl("wss://h.example.com/agent", "tok", "key", true)).toBe("https://h.example.com/#t=tok&k=key");
  expect(buildAccessUrl("ws://localhost:3091/agent", "tok", "key", false)).toBe("http://localhost:3091/#t=tok");
  const id = ensureIdentity(dir, { fingerprint: FP });
  const url = writeAccessUrl(dir, { ...DEFAULT_CONFIG, hubUrl: "wss://h.example.com/agent", e2e: true }, id);
  expect(url).toBe(`https://h.example.com/#t=${id.accessToken}&k=${id.e2eKey}`);
  expect(readFileSync(join(dir, "state", "access-url.txt"), "utf8")).toBe(url);
  expect(existsSync(join(dir, "config.json.tmp"))).toBe(false);
});

test("配置缺字段补默认值，未知字段保留，类型错误报字段", () => {
  expect(parseConfig({}).hubUrl).toBe(DEFAULT_CONFIG.hubUrl);
  expect(parseConfig({}).notify.doneMinSeconds).toBe(30);
  const withExtra = parseConfig({ deviceName: "pc1", customX: 1 });
  expect(withExtra.deviceName).toBe("pc1");
  expect((withExtra as Record<string, unknown>).customX).toBe(1);
  // claudeArgs 去重 skip，冲突报 claudeArgs
  expect(parseConfig({ claudeArgs: ["--dangerously-skip-permissions", "--model", "x"] }).claudeArgs).toEqual(["--model", "x"]);
  expect(() => parseConfig({ claudeArgs: ["--permission-mode", "default"] })).toThrow(ConfigError);
  try { parseConfig({ claudeArgs: ["--allow-dangerously-skip-permissions"] }); expect.unreachable(); } catch (e) { expect((e as ConfigError).field).toBe("claudeArgs"); expect((e as ConfigError).exitCode).toBe(2); }
  try { parseConfig({ workDirs: "nope" }); expect.unreachable(); } catch (e) { expect((e as ConfigError).field).toBe("workDirs"); }
  writeFileSync(join(dir, "config.json"), JSON.stringify({ launcher: "wt" }));
  expect(loadConfig(dir).launcher).toBe("wt");
});
