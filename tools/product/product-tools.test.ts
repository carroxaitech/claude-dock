import { test, expect, afterAll } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { unzipSync, zipSync } from "fflate";
import { APP_VERSION } from "../../packages/agent/src/main-shared";
import { blankKey, collectReleaseFiles, loadProductAt, releaseProduct, startBatText, syncProduct, verifyProductZip } from "./lib";

const ROOT = resolve(import.meta.dir, "..", "..", "..");
const base = join(ROOT, "tmp", `p19s6-${crypto.randomUUID()}`);
afterAll(() => { try { require("node:fs").rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
const TOKEN = "fixture-device-token-0123456789abcdef";
const FIXTURE_KEY = "FIXTURE-FAKE-KEY-0123456789abcdef";

function setup(name: string) {
  const root = join(base, name);
  cpSync(join(import.meta.dir, "fixture"), root, { recursive: true });
  // 个人与开发文件：分发包里必须排除
  writeFileSync(join(root, "launcher.config.ini"), "[work_dirs]\r\n1 = C:\\secret-project\r\n", "utf8");
  mkdirSync(join(root, "temp"), { recursive: true }); writeFileSync(join(root, "temp", "cc_1.json"), "x", "utf8");
  mkdirSync(join(root, "history"), { recursive: true }); writeFileSync(join(root, "history", "old.zip"), "x", "utf8");
  writeFileSync(join(root, "PROJECT.md"), "# dev", "utf8");
  writeFileSync(join(root, "old-release.zip"), "x", "utf8");
  const fakeExe = join(base, `${name}-dummy.exe`); writeFileSync(fakeExe, "MZ-dummy-exe", "utf8");
  const conpty = join(base, `${name}-conpty`); mkdirSync(conpty, { recursive: true });
  writeFileSync(join(conpty, "conpty.dll"), "dll", "utf8"); writeFileSync(join(conpty, "OpenConsole.exe"), "oc", "utf8");
  const term = join(base, `${name}-term`); mkdirSync(term, { recursive: true }); writeFileSync(join(term, "wt.exe"), "wt", "utf8");
  return { root, fakeExe, conpty, terminal: { dir: term, files: { "wt.exe": "x" } } };
}

test("P19-S6 start.bat：只含 ASCII、CRLF，exe 缺失时提示，调用 core\\<exe> launch", () => {
  const p = loadProductAt(join(import.meta.dir, "fixture"));
  const bat = startBatText(p);
  expect(/^[\x00-\x7f]*$/.test(bat)).toBe(true);
  expect(bat.includes("\r\n")).toBe(true);
  expect(/[^\r]\n/.test(bat)).toBe(false);
  expect(bat).toContain('"%~dp0core\\fixture-agent.exe" launch');
  expect(bat).toContain("title fixture-agent-launcher");
  expect(startBatText({ ...p, name: "中文产品" })).toContain("title fixture-agent");
  expect(blankKey("url = a\r\nKEY = secret\r\nmodel = m\r\n")).toBe("url = a\r\nKEY =\r\nmodel = m\r\n");
});

test("P19-S6 sync：core 文件与 CORE_VERSION、start.bat、首次生成 data/config.json（之后不覆盖）", async () => {
  const s = setup("sync");
  const r = await syncProduct({ root: s.root, exeSource: s.fakeExe, token: TOKEN, stopDaemon: false, conptyDir: s.conpty, log: () => {} });
  for (const f of ["fixture-agent.exe", "conpty.dll", "OpenConsole.exe", "THIRD_PARTY_NOTICES.txt", "CORE_VERSION.txt"]) expect(existsSync(join(s.root, "core", f))).toBe(true);
  const ver = readFileSync(join(s.root, "core", "CORE_VERSION.txt"), "utf8");
  expect(ver).toContain(`core ${APP_VERSION}`);
  expect(ver).toContain(`${r.files[0]!.sha256}  fixture-agent.exe`);
  expect(readFileSync(join(s.root, "start.bat"), "utf8")).toBe(r.startBat);
  expect(r.configCreated).toBe(true);
  expect(JSON.parse(readFileSync(join(s.root, "data", "config.json"), "utf8"))).toEqual({ hubUrl: "wss://hub.example.test/agent", deviceToken: TOKEN });
  writeFileSync(join(s.root, "data", "config.json"), JSON.stringify({ deviceName: "mine" }), "utf8");
  const r2 = await syncProduct({ root: s.root, exeSource: s.fakeExe, token: TOKEN, stopDaemon: false, conptyDir: s.conpty, log: () => {} });
  expect(r2.configCreated).toBe(false);
  expect(readFileSync(join(s.root, "data", "config.json"), "utf8")).toContain("mine");
});

test("P19-S6 release + verify：两个包，排除个人与开发文件，Key 清空，令牌只在 data/config.json，校验全部通过", async () => {
  const s = setup("rel");
  await syncProduct({ root: s.root, exeSource: s.fakeExe, token: TOKEN, stopDaemon: false, conptyDir: s.conpty, log: () => {} });
  const zips = await releaseProduct({ root: s.root, token: TOKEN, date: "20261125", terminal: s.terminal, log: () => {} });
  expect(zips.map((z) => z.split(/[\\/]/).pop())).toEqual([`fixture-agent-${APP_VERSION}-20261125.zip`, `fixture-agent-${APP_VERSION}-20261125-wt.zip`]);
  const names = Object.keys(unzipSync(new Uint8Array(readFileSync(zips[0]!))));
  expect(names.sort()).toEqual(["README.txt", "core/CORE_VERSION.txt", "core/OpenConsole.exe", "core/THIRD_PARTY_NOTICES.txt", "core/conpty.dll", "core/fixture-agent.exe", "data/config.json", "product.json", "profiles/fixture.cfg", "start.bat", "templates/claudecode.tpl.json"]);
  for (const z of zips) {
    const v = verifyProductZip({ zip: z, root: s.root, token: TOKEN });
    expect(v.lines.filter((l) => l.startsWith("FAIL"))).toEqual([]);
    expect(v.fails).toBe(0);
  }
  const wtNames = Object.keys(unzipSync(new Uint8Array(readFileSync(zips[1]!))));
  expect(wtNames).toContain("core/terminal/wt.exe");
  expect(wtNames).toContain("core/terminal/.portable");
});

test("P19-S6 verify 能发现问题：真实 Key 外泄、令牌出现在别处、带了个人文件", async () => {
  const s = setup("bad");
  await syncProduct({ root: s.root, exeSource: s.fakeExe, token: TOKEN, stopDaemon: false, conptyDir: s.conpty, log: () => {} });
  const p = loadProductAt(s.root);
  const files = collectReleaseFiles(s.root, p, TOKEN);
  files["notes.txt"] = new TextEncoder().encode(`key=${FIXTURE_KEY} token=${TOKEN}`);
  files["launcher.config.ini"] = new TextEncoder().encode("[work_dirs]");
  const bad = join(base, "bad.zip");
  writeFileSync(bad, zipSync(files));
  const v = verifyProductZip({ zip: bad, root: s.root, token: TOKEN });
  const failed = v.lines.filter((l) => l.startsWith("FAIL")).join("\n");
  expect(failed).toContain("本机真实 Key 不在包内");
  expect(failed).toContain("设备令牌只在 data/config.json");
  expect(failed).toContain("不含个人与开发文件");
  // 输出里不出现 Key 与令牌本身
  expect(v.lines.join("\n")).not.toContain(FIXTURE_KEY);
  expect(v.lines.join("\n")).not.toContain(TOKEN);
});
