import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMsg } from "@claudedock/shared";
import { startStack, type Stack } from "./helpers";
import { addWorkDir } from "../../src/workdirs";
import { defaultEntryDir } from "../../src/product";
import { FAKE_KEY, FAKE_URL, writeCfg, type ProductFixture } from "../util-product";
import { tmpDir, cleanupDir, waitFor } from "../util";

let stack: Stack & { product?: ProductFixture };
let argvLog: string;
const scratch = tmpDir("p19s3-int");
const saved: Record<string, string | undefined> = {};
const ack = (m: AgentMsg) => (m.type === "ack" ? m : null);

beforeAll(async () => {
  argvLog = join(scratch, "argv.jsonl");
  for (const k of ["FAKE_ARGV_LOG", "HTTP_PROXY", "https_proxy"]) saved[k] = process.env[k];
  process.env.FAKE_ARGV_LOG = argvLog;
  // 模拟启动菜单的终端里设置了代理：宿主会保留它们（P18-S7），产品档案要求清除
  process.env.HTTP_PROXY = "http://127.0.0.1:10808";
  process.env.https_proxy = "http://127.0.0.1:10808";
  stack = await startStack({ e2e: true, product: {} });
}, 30000);
afterAll(async () => {
  await stack?.stop();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  cleanupDir(scratch);
});

type Launch = { argv: string[]; proxyVars: string[]; settingsText: string; cwd: string };
const launches = (): Launch[] => (existsSync(argvLog) ? readFileSync(argvLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Launch) : []);

async function openAndIdle(cwd: string, reqId: string, origin: "phone" | "pc"): Promise<string> {
  let sid: string;
  if (origin === "phone") {
    const r = ack(await stack.phone.request({ type: "session.open", v: 1, reqId, cwd, continueLast: false }, 30000));
    expect(r?.ok).toBe(true);
    sid = r!.sessionId!;
  } else {
    const r = await stack.daemon.launcher.open({ cwd, continueLast: false, origin: "pc" });
    expect(r.ok).toBe(true);
    sid = (r as { sessionId: string }).sessionId;
  }
  await stack.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid && m.session.state.phase === "idle", 30000);
  return sid;
}
async function close(sid: string, reqId: string): Promise<void> {
  await stack.phone.request({ type: "session.close", v: 1, reqId, sessionId: sid }, 10000);
  await stack.phone.waitFor((m) => m.type === "session.removed" && m.sessionId === sid, 15000);
}

test("P19-S3 手机拉起的会话使用产品档案：--model / --settings、settings 内容、清除代理、会话结束删除 settings", async () => {
  const sid = await openAndIdle(stack.workDir, "p1", "phone");
  const l = launches().at(-1)!;
  const mi = l.argv.indexOf("--model");
  expect(mi).toBeGreaterThan(-1);
  expect(l.argv[mi + 1]).toBe("yy-claude");
  const si = l.argv.indexOf("--settings");
  const settingsPath = l.argv[si + 1]!;
  expect(settingsPath).toBe(join(stack.home, "state", "run", sid, "settings.json"));
  expect(l.argv).toContain("--dangerously-skip-permissions");
  const s = JSON.parse(l.settingsText) as { env: Record<string, string>; model: string; availableModels: string[] };
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe(FAKE_KEY);
  expect(s.env.ANTHROPIC_BASE_URL).toBe(FAKE_URL);
  expect(s.model).toBe("yy-claude");
  expect(s.availableModels).toContain("yy-claude-pro");
  expect(l.proxyVars).toEqual([]);
  expect(existsSync(settingsPath)).toBe(true);
  await close(sid, "p2");
  await waitFor(() => !existsSync(settingsPath), 10000);
}, 90000);

test("P19-S3 电脑拉起的会话同样使用产品档案", async () => {
  const before = launches().length;
  const sid = await openAndIdle(stack.workDir, "c1", "pc");
  const l = launches()[before]!;
  expect(l.argv[l.argv.indexOf("--model") + 1]).toBe("yy-claude");
  expect(JSON.parse(l.settingsText).env.ANTHROPIC_AUTH_TOKEN).toBe(FAKE_KEY);
  await close(sid, "c2");
}, 90000);

test("P19-S3 Key 未填写：session.open 返回带文件名的 launch_failed，不拉起任何会话", async () => {
  const f = stack.product!;
  const before = launches().length;
  writeCfg(f.cfgPath, { key: "" });
  try {
    const r = ack(await stack.phone.request({ type: "session.open", v: 1, reqId: "k1", cwd: stack.workDir, continueLast: false }, 10000));
    expect(r?.ok).toBe(false);
    expect(r?.code).toBe("launch_failed");
    expect(r?.message ?? "").toContain("key 未填写");
    expect(r?.message ?? "").toContain(f.cfgPath);
    await Bun.sleep(500);
    expect(launches().length).toBe(before);
  } finally { writeCfg(f.cfgPath); }
}, 30000);

test("P19-S4 手机端目录：ini 列表 + 用户主目录；主目录子目录被拒绝；ini 修改后自动推送", async () => {
  const snap = await stack.phone.waitFor((m) => m.type === "snapshot", 5000).catch(() => null);
  const home = defaultEntryDir();
  const r = ack(await stack.phone.request({ type: "session.open", v: 1, reqId: "h1", cwd: join(home, "AppData"), continueLast: false }, 10000));
  expect(r?.ok).toBe(false);
  expect(r?.code).toBe("bad_cwd");
  expect(snap === null || snap.type === "snapshot").toBe(true);
  const newDir = join(stack.workDir, "..");
  addWorkDir(stack.home, newDir);
  const s2 = await stack.phone.waitFor((m) => m.type === "snapshot" && m.device.workDirs.includes(newDir), 8000);
  if (s2.type !== "snapshot") throw new Error("no snapshot");
  expect(s2.device.workDirs[0]).toBe(stack.workDir);
  expect(s2.device.workDirs.at(-1)).toBe(home);
  expect(s2.device.allowAnyDir).toBe(false);
}, 30000);

test("P19-S3 日志与状态文件中没有 Key", async () => {
  const logs = join(stack.home, "state", "logs");
  const files = existsSync(logs) ? readdirSync(logs) : [];
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) expect(readFileSync(join(logs, f), "utf8")).not.toContain(FAKE_KEY);
  for (const f of ["identity.json", "local.json", "access-url.txt"]) {
    const p = join(stack.home, "state", f);
    if (existsSync(p)) expect(readFileSync(p, "utf8")).not.toContain(FAKE_KEY);
  }
  expect(readFileSync(join(stack.home, "config.json"), "utf8")).not.toContain(FAKE_KEY);
});
