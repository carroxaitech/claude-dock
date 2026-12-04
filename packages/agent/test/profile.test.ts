import { test, expect, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadProduct } from "../src/product";
import { clearProxyEnv, isKeyMissing, parseCfgLines, profileArgs, profileStatus, ProfileError, readProfile, renderSettings, stripModelSettingsArgs, writeSessionSettings } from "../src/profile";
import { readAllLines } from "../src/ini";
import { tmpDir, cleanupDir } from "./util";
import { FAKE_KEY, FAKE_URL, makeProduct, writeCfg } from "./util-product";

const base = tmpDir("p19s3");
afterAll(() => cleanupDir(base));

const profileError = (fn: () => unknown): ProfileError | null => {
  try { fn(); return null; } catch (e) { if (e instanceof ProfileError) return e; throw e; }
};

test("P19-S3 cfg 解析：大小写、注释、BOM、CRLF、= 在行首的行跳过", () => {
  expect(parseCfgLines(["URL = a", "# key = x", "; model = y", "=bad", "Key=  k1  ", "", "model = m"])).toEqual({ url: "a", key: "k1", model: "m" });
  const f = join(base, "bom.cfg");
  writeCfg(f, { crlf: true, bom: true });
  expect(parseCfgLines(readAllLines(f))).toEqual({ url: FAKE_URL, key: FAKE_KEY, model: "yy-claude" });
  expect(isKeyMissing("")).toBe(true);
  for (const k of ["请填写Key", "your-key", "XXX", "placeholder", "Example123"]) expect(isKeyMissing(k)).toBe(true);
  expect(isKeyMissing(FAKE_KEY)).toBe(false);
});

test("P19-S3 读取档案：成功时取 url/key/model；model 为空用 defaultModel", () => {
  const f = makeProduct(join(base, "ok"));
  const p = readProfile(loadProduct(f.home))!;
  expect(p.url).toBe(FAKE_URL);
  expect(p.key).toBe(FAKE_KEY);
  expect(p.model).toBe("yy-claude");
  expect(p.clearProxyEnv).toBe(true);
  writeCfg(f.cfgPath, { model: "" });
  expect(readProfile(loadProduct(f.home))!.model).toBe("yy-claude");
  writeCfg(f.cfgPath, { model: "yy-claude-pro" });
  expect(readProfile(loadProduct(f.home))!.model).toBe("yy-claude-pro");
  // 产品没有 profile 时为 null
  const g = makeProduct(join(base, "noprof"), { withProfile: false });
  expect(readProfile(loadProduct(g.home))).toBeNull();
  expect(profileStatus(loadProduct(g.home))).toEqual({ state: "none" });
});

test("P19-S3 档案错误：文字同 yy 原版，指出要改的文件，任何情况都不含 Key", () => {
  const f = makeProduct(join(base, "err"));
  const lp = () => loadProduct(f.home);
  writeCfg(f.cfgPath, { key: "" });
  let e = profileError(() => readProfile(lp()))!;
  expect(e.message).toBe(`profile 中 key 未填写。请先在 ${f.cfgPath} 的 key = 后面填入 New-API 的 Key，再重新启动。`);
  expect(e.file).toBe(f.cfgPath);
  writeCfg(f.cfgPath, { key: "请填写你的Key" });
  expect(profileError(() => readProfile(lp()))!.message).toContain("key 未填写");
  writeCfg(f.cfgPath, { url: "" });
  expect(profileError(() => readProfile(lp()))!.message).toBe(`profile 中 url 为空：${f.cfgPath}`);
  writeCfg(f.cfgPath);
  writeFileSync(join(f.root, "profiles", "second.cfg"), "url = x\n", "utf8");
  expect(profileError(() => readProfile(lp()))!.message).toBe("profiles 目录下只能放一个 .cfg 文件，当前有 2 个。");
  rmSync(join(f.root, "profiles", "second.cfg")); rmSync(f.cfgPath);
  expect(profileError(() => readProfile(lp()))!.message).toBe("profiles 目录下没有 .cfg 文件。");
  writeCfg(f.cfgPath);
  rmSync(f.templatePath);
  e = profileError(() => readProfile(lp()))!;
  expect(e.message).toBe(`模板不存在：${f.templatePath}`);
  // 渲染后不是合法 JSON（Key 里带双引号）：报错且不含 Key
  const bad = `${FAKE_KEY}"oops`;
  const err = profileError(() => renderSettings({ url: FAKE_URL, key: bad, model: "m", templateText: '{"k":"{{KEY}}"}', templatePath: "t.json" }))!;
  expect(err.message).toContain("模板渲染后不是合法 JSON");
  expect(err.message).not.toContain(FAKE_KEY);
  const st = profileStatus(lp());
  expect(st.state).toBe("error");
  expect(JSON.stringify(st)).not.toContain(FAKE_KEY);
});

test("P19-S3 渲染结果与 yy 原版 PowerShell（同一段 Replace 与 WriteAllText）逐字节一致", () => {
  const f = makeProduct(join(base, "ps"));
  const p = readProfile(loadProduct(f.home))!;
  const out = join(base, "ps-rendered.json");
  // 原版 start.bat 第 278–282 行：ReadAllText → .Replace 三次 → WriteAllText(UTF8 无 BOM)
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$tpl = [IO.File]::ReadAllText($env:T_TPL)",
    "$rendered = $tpl.Replace('{{URL}}', $env:T_URL).Replace('{{KEY}}', $env:T_KEY).Replace('{{MODEL}}', $env:T_MODEL)",
    "[IO.File]::WriteAllText($env:T_OUT, $rendered, (New-Object Text.UTF8Encoding($false)))",
  ].join("\r\n");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, encoding: "utf8",
    env: { ...process.env, T_TPL: f.templatePath, T_URL: p.url, T_KEY: p.key, T_MODEL: p.model, T_OUT: out },
  });
  expect(r.status).toBe(0);
  const ours = Buffer.from(renderSettings(p), "utf8");
  expect(Buffer.compare(ours, readFileSync(out))).toBe(0);
  const parsed = JSON.parse(ours.toString("utf8")) as { env: Record<string, string>; model: string };
  expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toBe(FAKE_KEY);
  expect(parsed.env.ANTHROPIC_BASE_URL).toBe(FAKE_URL);
  expect(parsed.model).toBe("yy-claude");
});

test("P19-S3 会话 settings、参数与环境", () => {
  const f = makeProduct(join(base, "sess"));
  const p = readProfile(loadProduct(f.home))!;
  const run = join(f.home, "state", "run", "sid-1");
  const file = writeSessionSettings(run, p);
  expect(file).toBe(join(run, "settings.json"));
  expect(existsSync(file)).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(renderSettings(p));
  expect(stripModelSettingsArgs(["--model", "x", "--verbose", "--settings", "s.json", "--model=y", "--settings=z", "--foo"])).toEqual(["--verbose", "--foo"]);
  expect(profileArgs("yy-claude", file)).toEqual(["--model", "yy-claude", "--settings", file]);
  expect(clearProxyEnv({ HTTP_PROXY: "a", https_proxy: "b", All_Proxy: "c", no_proxy: "d", PATH: "p" })).toEqual({ PATH: "p" });
  mkdirSync(join(base, "x"), { recursive: true });
});
