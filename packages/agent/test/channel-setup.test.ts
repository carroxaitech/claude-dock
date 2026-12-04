import { test, expect, afterAll } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { channelStatusLines, runChannelSetup, type SetupUI } from "../src/menu/channel-setup";
import { BIND_CODE_TTL_MS, consumeBindCode, createBindCode, loadChannelsState } from "../src/daemon/channels/store";
import { loadConfig } from "../src/config";
import { sanitizeMeta } from "../src/log";
import { tmpDir, cleanupDir } from "./util";
import { makeProduct } from "./util-product";

const base = tmpDir("p19s8");
afterAll(() => cleanupDir(base));
const TOKEN = "123456789:AAFakeTokenForSetupTest_abcdefghij";
let n = 0;
function home(): string { const h = join(base, `h${++n}`); mkdirSync(h, { recursive: true }); writeFileSync(join(h, "config.json"), "{}", "utf8"); return h; }
function ui(answers: (string | null)[]): SetupUI & { out: string[]; masked: string[] } {
  const out: string[] = []; const masked: string[] = [];
  return { out, masked, print: (l) => out.push(l), readLine: async (p, mask) => { out.push(p); if (mask) masked.push(p); return answers.length ? answers.shift()! : null; } };
}

test("P19-S8 绑定码：6 位、10 分钟有效、只能用一次、错 5 次作废、替换旧账号", () => {
  const h = home();
  const t0 = 1_000_000;
  const code = createBindCode(h, t0);
  expect(code).toMatch(/^\d{6}$/);
  expect(JSON.stringify(loadChannelsState(h))).not.toContain(code);
  expect(consumeBindCode(h, "telegram", code, { userId: "1", chatId: "1" }, t0 + BIND_CODE_TTL_MS + 1)).toEqual({ ok: false, reason: "expired" });
  const c2 = createBindCode(h, t0);
  const wrong = c2 === "000000" ? "111111" : "000000";
  for (let i = 0; i < 4; i++) expect(consumeBindCode(h, "telegram", wrong, { userId: "1", chatId: "1" }, t0)).toEqual({ ok: false, reason: "wrong" });
  expect(consumeBindCode(h, "telegram", wrong, { userId: "1", chatId: "1" }, t0)).toEqual({ ok: false, reason: "too_many" });
  expect(consumeBindCode(h, "telegram", c2, { userId: "1", chatId: "1" }, t0)).toEqual({ ok: false, reason: "no_code" });
  const c3 = createBindCode(h, t0);
  expect(consumeBindCode(h, "telegram", c3, { userId: "1", chatId: "1", userName: "a" }, t0).ok).toBe(true);
  expect(consumeBindCode(h, "telegram", c3, { userId: "2", chatId: "2" }, t0)).toEqual({ ok: false, reason: "no_code" });
  const c4 = createBindCode(h, t0);
  expect(consumeBindCode(h, "telegram", c4, { userId: "2", chatId: "2" }, t0).ok).toBe(true);
  expect(loadChannelsState(h).bindings.telegram?.userId).toBe("2");
});

test("P19-S8 设置 Telegram：令牌以 * 输入、格式校验、保存并给出绑定码；状态行；解除绑定", async () => {
  const h = home();
  expect(channelStatusLines(h)).toEqual(["  Telegram：未设置", "  飞书：未设置"]);
  const bad = ui(["1", "not-a-token"]);
  await runChannelSetup(h, bad);
  expect(bad.out.join("\n")).toContain("令牌格式不对");
  expect(loadConfig(h).channels.telegram.enabled).toBe(false);
  const u = ui(["1", TOKEN, "http://127.0.0.1:10808"]);
  await runChannelSetup(h, u);
  expect(u.masked).toEqual(["  机器人令牌: "]);
  const cfg = loadConfig(h);
  expect(cfg.channels.telegram).toMatchObject({ enabled: true, botToken: TOKEN, proxy: "http://127.0.0.1:10808" });
  const text = u.out.join("\n");
  expect(text).toMatch(/绑定码：\d{6}/);
  expect(text).not.toContain(TOKEN);
  expect(channelStatusLines(h)[0]).toBe("  Telegram：已设置，未绑定");
  const code = /绑定码：(\d{6})/.exec(text)![1]!;
  expect(consumeBindCode(h, "telegram", code, { userId: "7", chatId: "7", userName: "me" }).ok).toBe(true);
  expect(channelStatusLines(h)[0]).toBe("  Telegram：已绑定（me）");
  const un = ui(["4"]);
  await runChannelSetup(h, un);
  expect(un.out.join("\n")).toContain("已解除 Telegram 的绑定");
  expect(loadChannelsState(h).bindings.telegram).toBeUndefined();
  const proxyBad = ui(["1", TOKEN, "10808"]);
  await runChannelSetup(h, proxyBad);
  expect(proxyBad.out.join("\n")).toContain("代理地址格式不对");
});

test("P19-S8 产品模式：凭据写入 data/config.json，不影响产品叠加字段；日志过滤令牌字段", async () => {
  const f = makeProduct(join(base, "prod"), { iniLines: ["[work_dirs]", "1 = C:\\x", "[state]"] });
  await runChannelSetup(f.home, ui(["1", TOKEN, ""]));
  const raw = JSON.parse(readFileSync(join(f.home, "config.json"), "utf8")) as Record<string, any>;
  expect(raw.channels.telegram.botToken).toBe(TOKEN);
  expect(raw.workDirs).toEqual([]);
  expect(loadConfig(f.home).workDirs).toEqual(["C:\\x"]);
  expect(sanitizeMeta({ botToken: "x", appSecret: "y", deviceToken: "z", ok: 1 })).toEqual({ ok: 1 });
  const none = ui(["3"]);
  await runChannelSetup(join(base, "empty-not-exist"), none).catch(() => {});
});
