import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyProduct, ConfigError, DEFAULT_CONFIG, loadConfig, loadRawConfig, saveConfig } from "../src/config";
import { defaultEntryDir, loadProduct, parseProduct, ProductError, productRootForExeDir, productRootForHome } from "../src/product";
import { autostartFileName } from "../src/daemon/autostart";
import { phoneWorkDirs } from "../src/daemon/daemon";
import { buildWtArgs, validateCwd, windowTitle } from "../src/daemon/launcher";
import { tmpDir, cleanupDir } from "./util";
import { makeProduct } from "./util-product";

const base = tmpDir("p19s2");
afterAll(() => cleanupDir(base));

const VALID = { schema: 1, id: "yy-agent", name: "yy-agent-launcher", exeName: "yy-agent.exe" };

test("P19-S2 product.json 校验：默认值、字段错误报字段名", () => {
  const p = parseProduct(VALID);
  expect(p.windowTitle).toBe("");
  expect(p.launcher.closeAfterOpen).toBe(true);
  expect(p.profile).toBeUndefined();
  expect(parseProduct({ ...VALID, profile: {} }).profile).toEqual({ dir: "profiles", template: "templates/claudecode.tpl.json", defaultModel: "", clearProxyEnv: true, keyLabel: "Key" });
  const field = (raw: unknown) => { try { parseProduct(raw); return "ok"; } catch (e) { return e instanceof ProductError ? e.field : "other"; } };
  expect(field({ ...VALID, id: "YY Agent" })).toBe("id");
  expect(field({ ...VALID, exeName: "core\\yy.exe" })).toBe("exeName");
  expect(field({ ...VALID, exeName: "yy.bat" })).toBe("exeName");
  expect(field({ ...VALID, schema: 2 })).toBe("schema");
  expect(field([])).toBe("(root)");
  expect(field({ ...VALID, extra: { kept: true } })).toBe("ok");
});

test("P19-S2 产品模式判定：data 目录 + 上一级 product.json；exe 上一级 product.json", () => {
  const f = makeProduct(join(base, "a"));
  expect(productRootForHome(f.home)).toBe(f.root);
  expect(productRootForHome(join(f.root, "other"))).toBeNull();
  expect(productRootForHome(join(base, "nope", "data"))).toBeNull();
  expect(productRootForExeDir(join(f.root, "core"))).toBe(f.root);
  expect(productRootForExeDir(join(base, "a"))).toBeNull();
  expect(loadProduct(f.home)?.product.id).toBe("yy-test");
  expect(loadProduct(join(base, "a"))).toBeNull();
});

test("P19-S2 loadConfig 叠加：hubUrl 缺省时取产品值、ini 目录、主目录只放本身、allowAnyDir 固定 false、标签名", () => {
  const wd1 = join(base, "w1"); const wd2 = join(base, "w2");
  const f = makeProduct(join(base, "b"), {
    iniLines: ["# c", "", "[work_dirs]", `2 = ${wd2}`, `1 = ${wd1}`, "3 = ", "", "[state]", `last_work_dir = ${wd1}`],
    config: { deviceToken: "t".repeat(24), allowAnyDir: true, workDirs: ["C:\\should-not-appear"] },
  });
  const cfg = loadConfig(f.home);
  expect(cfg.hubUrl).toBe("wss://hub.example.test/agent");
  expect(cfg.workDirs).toEqual([wd2, wd1]);
  expect(cfg.workDirsExact).toEqual([defaultEntryDir()]);
  expect(cfg.allowAnyDir).toBe(false);
  expect(cfg.windowTitle).toBe("yy-claude");
  // config.json 自己设置了 hubUrl 时以它为准
  writeFileSync(join(f.home, "config.json"), JSON.stringify({ hubUrl: "ws://127.0.0.1:1/agent" }), "utf8");
  expect(loadConfig(f.home).hubUrl).toBe("ws://127.0.0.1:1/agent");
  // ini 不存在时按原版种子内容
  const g = makeProduct(join(base, "c"), { iniLines: null });
  expect(loadConfig(g.home).workDirs).toEqual(["D:\\Project"]);
  expect(existsSync(g.iniPath)).toBe(false);
});

test("P19-S2 product.json 损坏：loadConfig 报 product.<字段>（退出码 2 的处理沿用 ConfigError）", () => {
  const f = makeProduct(join(base, "d"), { product: { id: "Bad Id" } });
  let err: unknown = null;
  try { loadConfig(f.home); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(ConfigError);
  expect((err as ConfigError).field).toBe("product.id");
  writeFileSync(f.productPath, "{not json", "utf8");
  try { loadConfig(f.home); err = null; } catch (e) { err = e; }
  expect((err as ConfigError).field).toBe("product.(root)");
});

test("P19-S2 saveConfig：产品模式下不把叠加出来的目录、Hub 地址写进 config.json", () => {
  const wd = join(base, "w3");
  const f = makeProduct(join(base, "e"), { iniLines: ["[work_dirs]", `1 = ${wd}`, "[state]"], config: { deviceName: "pc-a" } });
  const cfg = loadConfig(f.home);
  cfg.deviceName = "pc-b";
  saveConfig(f.home, cfg);
  const raw = JSON.parse(readFileSync(join(f.home, "config.json"), "utf8")) as Record<string, unknown>;
  expect(raw.deviceName).toBe("pc-b");
  expect(raw.workDirs).toEqual([]);
  expect(raw.workDirsExact).toEqual([]);
  expect(raw.hubUrl).toBe(DEFAULT_CONFIG.hubUrl);
  expect(raw.allowAnyDir).toBe(false);
  expect(loadRawConfig(f.home).windowTitle).toBe("");
});

test("P19-S2 通用包不受影响：没有 product.json 时 loadConfig 与 loadRawConfig 相同", () => {
  const home = join(base, "classic");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ workDirs: ["C:\\x"], allowAnyDir: true }), "utf8");
  expect(loadConfig(home)).toEqual(loadRawConfig(home));
  expect(loadConfig(home).windowTitle).toBe("");
  expect(applyProduct(loadRawConfig(home), { root: home, product: parseProduct(VALID) }).workDirs).toEqual(["C:\\x"]);
});

test("P19-S2 开机自启文件名：通用包 ClaudeDock.cmd，产品模式 <id>.cmd", () => {
  const f = makeProduct(join(base, "f"));
  expect(autostartFileName(f.home)).toBe("yy-test.cmd");
  expect(autostartFileName(join(base, "classic"))).toBe("ClaudeDock.cmd");
});

test("P19-S4 手机端目录与 cwd 校验：主目录放在最后、只允许本身", () => {
  const home = defaultEntryDir();
  const cfg = { ...DEFAULT_CONFIG, workDirs: [base], workDirsExact: [home] };
  expect(phoneWorkDirs(cfg)).toEqual([base, home]);
  expect(phoneWorkDirs({ ...cfg, workDirs: [home.toUpperCase()] })).toEqual([home.toUpperCase()]);
  expect(validateCwd(home, [base], false, [home]).ok).toBe(true);
  const sub = join(home, "AppData");
  expect(existsSync(sub)).toBe(true);
  expect(validateCwd(sub, [base], false, [home])).toEqual({ ok: false, code: "bad_cwd", message: "cwd outside workDirs" });
  expect(validateCwd(join(base, "f"), [base], false, [home]).ok).toBe(true);
});

test("P19-S2 会话窗口标签名：配置了 windowTitle 时用它（去掉 ; 和 \"）", () => {
  expect(windowTitle("D:\\proj\\abc")).toBe("Claude · abc");
  expect(windowTitle("D:\\proj\\abc", "yy-claude")).toBe("yy-claude");
  expect(windowTitle("D:\\proj\\abc", 'a;b"c')).toBe("abc");
  const args = buildWtArgs({ cwd: "D:\\proj\\abc", shell: "pwsh.exe", encoded: "AAA", title: "yy-claude" });
  expect(args[args.indexOf("--title") + 1]).toBe("yy-claude");
});
