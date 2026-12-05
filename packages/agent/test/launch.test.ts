import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import { APP_VERSION } from "../src/main-shared";
import { runLaunch, menuBlock, cleanupLegacyTemp, type LaunchDeps, type LaunchIO } from "../src/menu/launch";
import { keyReaderFromList, parseKeys, dispWidth, truncateWidth, type Key } from "../src/menu/keys";
import { defaultEntryDir } from "../src/product";
import { ensureIdentity } from "../src/identity";
import { tmpDir, cleanupDir } from "./util";
import { makeProduct, writeCfg, type ProductFixture } from "./util-product";

const base = tmpDir("p19s5");
afterAll(() => cleanupDir(base));
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
const UP = "\x1b[A", DOWN = "\x1b[B", ESC: Key = { name: "escape" }, ENTER = "\r";

let n = 0;
function setup(opts: { key?: string; last?: "a" | "b" | "" | "missing" } = {}) {
  const root = join(base, `case${++n}`);
  const a = join(root, "projA"); const b = join(root, "项目B");
  mkdirSync(a, { recursive: true }); mkdirSync(b, { recursive: true });
  const missing = join(root, "gone");
  const last = opts.last === undefined ? b : opts.last === "a" ? a : opts.last === "b" ? b : opts.last === "missing" ? missing : "";
  const f = makeProduct(root, {
    ...(opts.key !== undefined ? { key: opts.key } : {}),
    iniLines: ["# t", "", "[work_dirs]", `1 = ${a}`, `2 = ${b}`, `3 = ${missing}`, "", "[state]", `last_work_dir = ${last}`],
    config: { deviceToken: "t".repeat(24), hubUrl: "ws://127.0.0.1:9/agent" },
  });
  return { f, a, b, missing };
}

interface Run { code: number; out: string; opens: { cwd: string; cont: boolean }[]; calls: Record<string, number>; f: ProductFixture }
async function run(f: ProductFixture, input: (Key | string)[] | { lines: (string | null)[] }, extra: Partial<LaunchDeps> & { openOk?: boolean } = {}): Promise<Run> {
  let out = "";
  const opens: { cwd: string; cont: boolean }[] = [];
  const calls: Record<string, number> = { ensure: 0, qr: 0, doctor: 0, sleep600: 0, autoOn: 0, autoOff: 0 };
  let auto = false;
  const lines = Array.isArray(input) ? null : [...input.lines];
  const io: LaunchIO = {
    write: (s) => { out += s; },
    keys: Array.isArray(input) ? keyReaderFromList(input) : null,
    readLine: async (prompt) => { out += prompt; const v = lines && lines.length ? lines.shift()! : null; if (v !== null) out += v + "\n"; return v; },
    columns: () => 240,
  };
  const deps: LaunchDeps = {
    home: f.home, io, isFirstRun: false,
    ensureDaemonFn: async () => { calls.ensure!++; return true; },
    healthFn: async () => ({ hub: "connected" }),
    checkClaude: () => null,
    openSession: async (_h, cwd, cont) => { opens.push({ cwd, cont }); return extra.openOk === false ? { ok: false, code: "launch_failed", message: "模拟失败" } : { ok: true, sessionId: "s1" }; },
    qrFn: async (_url, _io, waitKey) => { calls.qr!++; await waitKey(); },
    doctorFn: async () => { calls.doctor!++; return { lines: ["[ok] 模拟诊断"] }; },
    autostart: { status: () => ({ enabled: auto }), on: () => { auto = true; calls.autoOn!++; }, off: () => { auto = false; calls.autoOff!++; } },
    sleep: async (ms) => { if (ms === 600) calls.sleep600!++; },
    ...extra,
  };
  const code = await runLaunch(deps);
  return { code, out: strip(out), opens, calls, f };
}
const iniText = (f: ProductFixture) => readFileSync(f.iniPath, "utf8");

test("P19-S5 按键解析：方向键、单独 Esc、回车、Backspace、中文与粘贴", () => {
  expect(parseKeys("\x1b[A\x1b[B\x1b\r\x7f12中").map((k) => k.name + (k.ch ?? ""))).toEqual(["up", "down", "escape", "enter", "backspace", "char1", "char2", "char中"]);
  expect(parseKeys("\x1bOA\r\n\x03\x1b[3~").map((k) => k.name)).toEqual(["up", "enter", "ctrlc", "other"]);
  expect(dispWidth("★ D:\\项目")).toBe(2 + 1 + 3 + 4);
  expect(dispWidth(truncateWidth("D:\\很长很长很长的目录", 10))).toBeLessThanOrEqual(10);
});

test("P19-S5 默认高亮上次目录：标题四行、★、回车打开并保存上次目录，600 ms 后退出码 0", async () => {
  const { f, b } = setup();
  const r = await run(f, [ENTER]);
  expect(r.code).toBe(0);
  expect(r.calls.ensure).toBe(1);
  expect(r.out).toContain(`yy-agent-launcher  claude-dock v${APP_VERSION}\n  端点: https://newapi.example.test\n  默认模型: yy-claude\n  手机: Hub 已连接 · 开机自启 关`);
  expect(r.out).toContain("请选择工作目录   (↑/↓ 回车；或数字回车；0/Esc 退出)");
  expect(r.out).toContain(`> [3] ★ ${b}`);
  expect(r.out).toContain("[1]   Agent 默认（不指定路径）");
  expect(r.out).toContain("[5] + 新增路径...");
  expect(r.out).toContain("功能键: [c] 继续会话  [l] 关联目录  [h] 远程服务  [u] 检查更新  [q] 二维码  [r] 换链接  [s] 自启  [m] 聊天  [d] 诊断");
  expect(r.opens).toEqual([{ cwd: b, cont: false }]);
  expect(r.out).toContain(`工作目录: ${b}`);
  expect(r.out).toContain("已打开（窗口标题 yy-claude）");
  expect(r.calls.sleep600).toBe(1);
  expect(iniText(f)).toContain(`last_work_dir = ${b}\r\n`);
});

test("P19-S5 ↑↓ 边界、Agent 默认对应主目录并保存为空值", async () => {
  const { f } = setup();
  const r = await run(f, [UP, UP, UP, UP, ENTER]);
  expect(r.opens).toEqual([{ cwd: defaultEntryDir(), cont: false }]);
  expect(r.out).toContain("工作目录: (Agent 默认)");
  expect(iniText(f)).toContain("last_work_dir = \r\n");
  const r2 = await run(setup().f, [DOWN, DOWN, DOWN, DOWN, DOWN, DOWN, ESC]);
  expect(r2.code).toBe(0);
  expect(r2.opens).toEqual([]);
  expect(r2.out).toContain("> [5] + 新增路径...");
});

test("P19-S5 数字回车只移动高亮，再回车才打开；0 回车与 Esc 退出", async () => {
  const { f, a } = setup();
  const r = await run(f, ["2", ENTER, ENTER]);
  expect(r.out).toContain("已输入: 2  (回车确认 / Backspace 删除)");
  expect(r.opens).toEqual([{ cwd: a, cont: false }]);
  const r0 = await run(setup().f, ["0", ENTER]);
  expect(r0.code).toBe(0); expect(r0.opens).toEqual([]); expect(r0.out).toContain("已取消。");
  const re = await run(setup().f, [ESC]);
  expect(re.code).toBe(0); expect(re.opens).toEqual([]);
  const rb = await run(setup().f, ["9", { name: "backspace" }, "1", ENTER, ENTER]);
  expect(rb.opens).toEqual([{ cwd: defaultEntryDir(), cont: false }]);
});

test("P19-S5 新增路径：存在的目录写入 ini 并打开；不存在选 N 回到菜单，选 Y 写入后改用 Agent 默认", async () => {
  const { f, a } = setup();
  const newDir = join(a, "..", "newdir"); mkdirSync(newDir, { recursive: true });
  const r = await run(f, ["5", ENTER, ENTER, ...newDir.split(""), ENTER]);
  expect(r.opens).toEqual([{ cwd: newDir, cont: false }]);
  expect(iniText(f)).toContain(`4 = ${newDir}\r\n[state]`);
  const g = setup();
  const nope = join(g.a, "..", "nope-dir");
  const rn = await run(g.f, ["5", ENTER, ENTER, ...nope.split(""), ENTER, "N", ENTER, ESC]);
  expect(rn.opens).toEqual([]);
  expect(rn.out).toContain(`路径不存在: ${nope}  仍要使用? (Y/N)`);
  expect(iniText(g.f)).not.toContain(nope);
  const ry = await run(g.f, ["5", ENTER, ENTER, ...nope.split(""), ENTER, "y", ENTER]);
  expect(iniText(g.f)).toContain(`= ${nope}`);
  expect(ry.out).toContain(`[提示] 启动目录不存在，已忽略: ${nope}`);
  expect(ry.opens).toEqual([{ cwd: defaultEntryDir(), cont: false }]);
});

test("P19-S5 ini 中已不存在的目录：提示后改用 Agent 默认（同原版）", async () => {
  const { f } = setup({ last: "missing" });
  const r = await run(f, [ENTER]);
  expect(r.out).toContain("[提示] 启动目录不存在，已忽略");
  expect(r.opens).toEqual([{ cwd: defaultEntryDir(), cont: false }]);
});

test("P19-S5 功能键：q 二维码、r 更换链接、s 开机自启、d 诊断，执行后回到菜单；c 继续高亮目录的上次会话", async () => {
  const { f, b } = setup();
  const before = ensureIdentity(f.home).accessToken;
  const r = await run(f, ["q", "x", "r", "x", "s", "x", "s", "x", "d", "x", ESC]);
  expect(r.code).toBe(0);
  expect(r.calls.qr).toBe(1);
  expect(ensureIdentity(f.home).accessToken).not.toBe(before);
  expect(r.out).toContain("已更换手机链接");
  expect(r.calls.autoOn).toBe(1);
  expect(r.calls.autoOff).toBe(1);
  expect(r.out).toContain("手机: Hub 已连接 · 开机自启 开");
  expect(r.calls.doctor).toBe(1);
  expect(r.out).toContain("[ok] 模拟诊断");
  expect(r.opens).toEqual([]);
  const rc = await run(setup().f, ["C"]);
  expect(rc.opens.length).toBe(1);
  expect(rc.opens[0]!.cont).toBe(true);
  expect(rc.opens[0]!.cwd).toContain("项目B");
  expect(b).toContain("项目B");
});

test("P19-S5 打开失败：显示原因，按任意键回到菜单", async () => {
  const { f } = setup();
  const r = await run(f, [ENTER, "x", ESC], { openOk: false });
  expect(r.code).toBe(0);
  expect(r.opens.length).toBe(1);
  expect(r.out).toContain("打开失败：模拟失败");
  expect(r.calls.sleep600).toBe(0);
});

test("P19-S5 启动前检查：Key 未填写或没有 claude 时红字提示、按任意键关闭、退出码 1，不启动守护进程也不打开会话", async () => {
  const { f } = setup({ key: "" });
  const r = await run(f, ["x"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain(`[yy-agent-launcher] profile 中 key 未填写。请先在 ${f.cfgPath} 的 key = 后面填入 New-API 的 Key，再重新启动。`);
  expect(r.out).toContain("按任意键关闭...");
  expect(r.calls.ensure).toBe(0);
  expect(r.opens).toEqual([]);
  const g = setup();
  writeCfg(g.f.cfgPath);
  const rc = await run(g.f, ["x"], { checkClaude: () => "missing" });
  expect(rc.code).toBe(1);
  expect(rc.out).toContain("未找到 claude 命令，请先安装 Claude Code 并确认已加入 PATH。");
});

test("P19-S5 首次运行先显示二维码", async () => {
  const { f } = setup();
  const r = await run(f, ["x", ESC], { isFirstRun: true });
  expect(r.calls.qr).toBe(1);
  expect(r.out).toContain("首次运行");
});

test("P19-S5 编号列表模式（输入被重定向）：EOF、0、超范围、空行默认、序号、新增路径", async () => {
  const eof = await run(setup().f, { lines: [null] });
  expect(eof.code).toBe(0); expect(eof.out).toContain("输入已结束，已取消。");
  const zero = await run(setup().f, { lines: ["0"] });
  expect(zero.out).toContain("已取消。"); expect(zero.opens).toEqual([]);
  const bad = await run(setup().f, { lines: ["99", null] });
  expect(bad.out).toContain("输入无效，请重试。");
  const { f, b } = setup();
  const def = await run(f, { lines: [""] });
  expect(def.opens).toEqual([{ cwd: b, cont: false }]);
  expect(def.out).toContain("[3] ★ " + b);
  expect(def.out).toContain("[回车]默认  [0] 退出");
  const one = await run(setup().f, { lines: ["1"] });
  expect(one.opens).toEqual([{ cwd: defaultEntryDir(), cont: false }]);
  const g = setup();
  const nd = join(g.a, "..", "nd"); mkdirSync(nd, { recursive: true });
  const add = await run(g.f, { lines: ["5", nd] });
  expect(add.opens).toEqual([{ cwd: nd, cont: false }]);
  expect(iniText(g.f)).toContain(`4 = ${nd}`);
});

test("P19-S5 菜单块：每行补齐到同一宽度，高亮行反色，超宽截断", () => {
  const block = menuBlock(["★ Agent 默认（不指定路径）", "  D:\\a", "+ 新增路径..."], 0, "", 100);
  expect(block[0]!.startsWith("\x1b[30;47m")).toBe(true);
  const widths = block.slice(0, 4).map((l) => dispWidth(strip(l)));
  expect(new Set(widths).size).toBe(1);
  const narrow = menuBlock(["  " + "很".repeat(80)], 0, "", 40);
  expect(dispWidth(strip(narrow[0]!))).toBeLessThanOrEqual(39);
});

test("P19-S5 旧版 temp 清理：只删 7 天前的 cc_*.json / cc_*.ps1，其他文件不动", () => {
  const root = join(base, "legacy");
  const t = join(root, "temp"); mkdirSync(t, { recursive: true });
  const old = Date.now() / 1000 - 8 * 24 * 3600;
  for (const n of ["cc_1_2.json", "cc_1_2.ps1", "README.txt"]) { writeFileSync(join(t, n), "x"); utimesSync(join(t, n), old, old); }
  writeFileSync(join(t, "cc_new_1.json"), "x");
  expect(cleanupLegacyTemp(root)).toBe(2);
  expect(existsSync(join(t, "cc_1_2.json"))).toBe(false);
  expect(existsSync(join(t, "cc_1_2.ps1"))).toBe(false);
  expect(existsSync(join(t, "README.txt"))).toBe(true);
  expect(existsSync(join(t, "cc_new_1.json"))).toBe(true);
  expect(cleanupLegacyTemp(join(base, "no-such"))).toBe(0);
});

test("v1.3.10 双版本号展示、[u] 更新核心原地重载，以及方案 A 强制自动升级", async () => {
  const { f } = setup();
  const root = f.root;
  // 给 product.json 补上 version 与 update 字段
  const prodPath = join(root, "product.json");
  const prod = JSON.parse(readFileSync(prodPath, "utf8")) as Record<string, unknown>;
  prod.name = "yy-claude";
  prod.version = "1.3.0";
  prod.exeName = "yy-agent.exe";
  prod.update = { coreRepo: "carroxaitech/claude-dock", productRepo: "carroxaitech/yy-claude" };
  writeFileSync(prodPath, JSON.stringify(prod, null, 2), "utf8");
  mkdirSync(join(root, "core"), { recursive: true });
  writeFileSync(join(root, "core", "yy-agent.exe"), "OLD-BIN", "utf8");

  const coreZip = zipSync({ "claudedock.exe": new TextEncoder().encode("NEW-BIN-9.9.9") });
  const coreSha = createHash("sha256").update(coreZip).digest("hex");
  const mockFetch = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("claude-dock/releases/latest/download/latest.json")) {
      return Response.json({
        schema: 1, kind: "core", version: "9.9.9",
        assets: { core: { name: "claudedock-core-v9.9.9-win-x64.zip", url: "https://dl.test/core999.zip", size: coreZip.byteLength, sha256: coreSha } },
      });
    }
    if (u.includes("yy-claude/releases/latest/download/latest.json")) {
      return Response.json({ schema: 1, kind: "product", version: "1.3.0", assets: {} });
    }
    if (u === "https://dl.test/core999.zip") return new Response(coreZip);
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  // 1) 非强制更新：显示完整双版本号与新版本横幅，按 u + 回车后更新核心并原地重载进新版
  let relaunches = 0;
  const r1 = await run(f, ["u", ENTER], {
    sleep: (ms) => Bun.sleep(Math.min(ms, 200)),
    updateDeps: { fetchFn: mockFetch, stopDaemonFn: async () => undefined, startDaemonFn: async () => undefined },
    relaunchFn: () => { relaunches++; return 0; },
  });
  expect(r1.code).toBe(0);
  expect(r1.out).toContain(`yy-claude v1.3.0  claude-dock v${APP_VERSION}`);
  expect(r1.out).toContain("发现新版本（核心 9.9.9），按 [u] 更新");
  expect(relaunches).toBe(1);
  expect(readFileSync(join(root, "core", "yy-agent.exe"), "utf8")).toBe("NEW-BIN-9.9.9");

  // 2) 方案 A 强制升级（minVersion 高于当前版本）：无需按任何键，启动即自动升级并原地重载
  writeFileSync(join(root, "core", "yy-agent.exe"), "OLD-BIN-2", "utf8");
  const reqFetch = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("claude-dock/releases/latest/download/latest.json")) {
      return Response.json({
        schema: 1, kind: "core", version: "9.9.9", minVersion: "9.0.0",
        assets: { core: { name: "claudedock-core-v9.9.9-win-x64.zip", url: "https://dl.test/core999.zip", size: coreZip.byteLength, sha256: coreSha } },
      });
    }
    if (u.includes("yy-claude/releases/latest/download/latest.json")) {
      return Response.json({ schema: 1, kind: "product", version: "1.3.0", assets: {} });
    }
    if (u === "https://dl.test/core999.zip") return new Response(coreZip);
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  let reqRelaunches = 0;
  const r2 = await run(f, [], {
    sleep: (ms) => Bun.sleep(Math.min(ms, 200)),
    updateDeps: { fetchFn: reqFetch, stopDaemonFn: async () => undefined, startDaemonFn: async () => undefined },
    relaunchFn: () => { reqRelaunches++; return 0; },
  });
  expect(r2.code).toBe(0);
  expect(r2.out).toContain("发现重要更新");
  expect(reqRelaunches).toBe(1);
  expect(readFileSync(join(root, "core", "yy-agent.exe"), "utf8")).toBe("NEW-BIN-9.9.9");
});
