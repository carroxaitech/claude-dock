/**
 * P19-S6：产品同步与发布（REQUIREMENTS R10 / D15）。
 * - sync：把编译好的核心放进 <产品>\core\（exe 按 product.exeName 命名），写 CORE_VERSION.txt、生成 start.bat，
 *         缺少 data\config.json 时用 product.hubUrl 与部署令牌生成（令牌不打印）。
 * - release：在 <产品>\release\ 生成分发 zip（不带终端 / -wt 带 Windows Terminal Preview 便携版）。
 * - verify：解压检查结构、Key 为空、真实 Key 与令牌不外泄，可选实际运行 exe。
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { unzipSync, zipSync } from "fflate";
import { APP_VERSION } from "../../packages/agent/src/main-shared";
import { parseProduct, PRODUCT_FILE, type ProductConfig } from "../../packages/agent/src/product";
import { parseCfgLines } from "../../packages/agent/src/profile";
import { readAllLines } from "../../packages/agent/src/ini";
import { fetchConpty } from "../package/fetch-conpty";
import { fetchTerminal } from "../package/fetch-terminal";
import { compileAgent, guideBytes, noticeText, ROOT, sha256 } from "../package/shared";

export const CORE_DIR = "core";
export const CORE_VERSION_FILE = "CORE_VERSION.txt";
export const TERMINAL_DIR = "terminal";
/** 分发包里一律不带的路径（相对产品根目录，小写比较） */
export const RELEASE_EXCLUDE_TOP = new Set(["launcher.config.ini", "temp", "history", "release", "data", "core", "project.md", "progress.md", ".gitignore"]);

export function loadProductAt(root: string): ProductConfig {
  return parseProduct(JSON.parse(readFileSync(join(root, PRODUCT_FILE), "utf8").replace(/^\uFEFF/, "")));
}

/** start.bat：只含 ASCII，CRLF（BLUEPRINT §0.7）；exe 缺失时提示后暂停 */
export function startBatText(p: ProductConfig): string {
  const asciiName = /^[\x20-\x7e]+$/.test(p.name) ? p.name.replace(/[&|<>^%"]/g, "") : p.id;
  const exe = `%~dp0${CORE_DIR}\\${p.exeName}`;
  return [
    "@echo off",
    `title ${asciiName}`,
    `if not exist "${exe}" (`,
    `  echo ${CORE_DIR}\\${p.exeName} not found. Please extract the whole package again.`,
    "  pause",
    "  exit /b 1",
    ")",
    `"${exe}" launch`,
    "exit /b %errorlevel%",
    "",
  ].join("\r\n");
}

/** cfg 的 key 行清空（保留 "key =" 前缀与其余各行原样） */
export function blankKey(cfgText: string): string {
  return cfgText.replace(/^(\s*key\s*=).*$/gim, "$1");
}
/** 产品根目录下真实 cfg 的 Key（只在内存中比对用，不打印）；没有或未填写时为 null */
export function liveKeyOf(root: string, p: ProductConfig): string | null {
  if (!p.profile) return null;
  const dir = join(root, ...p.profile.dir.split(/[\\/]+/));
  if (!existsSync(dir)) return null;
  for (const f of readdirSync(dir)) {
    if (!f.toLowerCase().endsWith(".cfg")) continue;
    const key = parseCfgLines(readAllLines(join(dir, f))).key ?? "";
    if (key.length >= 8) return key;
  }
  return null;
}

function walk(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, base)); else if (e.isFile()) out.push(relative(base, p).split("\\").join("/"));
  }
  return out;
}

export interface SyncResult { coreDir: string; exePath: string; files: { name: string; sha256: string }[]; startBat: string; configCreated: boolean }

/** 停止产品目录里正在运行的守护进程（exe 被占用时无法覆盖）；没有 exe 时跳过 */
export function stopProductDaemon(root: string, p: ProductConfig): string {
  const exe = join(root, CORE_DIR, p.exeName);
  if (!existsSync(exe)) return "no exe";
  const r = spawnSync(exe, ["daemon", "stop"], { windowsHide: true, encoding: "utf8", timeout: 20000, env: { ...process.env, CLAUDEDOCK_HOME: "" } });
  return (r.stdout ?? "").trim() || `exit ${r.status}`;
}

export async function syncProduct(o: { root: string; exeSource?: string; token?: string | null; stopDaemon?: boolean; conptyDir?: string; log?: (s: string) => void }): Promise<SyncResult> {
  const log = o.log ?? ((s: string) => console.log(s));
  const p = loadProductAt(o.root);
  const coreDir = join(o.root, CORE_DIR);
  if (o.stopDaemon !== false) log(`stop daemon: ${stopProductDaemon(o.root, p)}`);
  mkdirSync(coreDir, { recursive: true });
  const exePath = join(coreDir, p.exeName);
  // 先编译到临时位置，再覆盖（exe 被占用时在这里报错，不留半个文件）
  let built = o.exeSource;
  if (!built) {
    const tmp = join(ROOT, "tmp", "product-build", p.id);
    mkdirSync(tmp, { recursive: true });
    built = join(tmp, p.exeName);
    compileAgent(built);
  }
  try { copyFileSync(built, exePath); } catch (e) {
    throw new Error(`无法覆盖 ${exePath}（可能仍在运行，请先关闭会话窗口并执行 core\\${p.exeName} daemon stop）：${String(e).slice(0, 120)}`);
  }
  const conptyDir = o.conptyDir ?? await fetchConpty();
  for (const f of ["conpty.dll", "OpenConsole.exe"]) copyFileSync(join(conptyDir, f), join(coreDir, f));
  writeFileSync(join(coreDir, "THIRD_PARTY_NOTICES.txt"), noticeText(false), "utf8");
  const names = [p.exeName, "conpty.dll", "OpenConsole.exe", "THIRD_PARTY_NOTICES.txt"];
  const files = names.map((name) => ({ name, sha256: sha256(readFileSync(join(coreDir, name))) }));
  writeFileSync(join(coreDir, CORE_VERSION_FILE), coreVersionText(p, files), "utf8");
  const startBat = startBatText(p);
  writeFileSync(join(o.root, "start.bat"), startBat, "utf8");
  // data\config.json：只在不存在时生成（已有的是使用者自己的配置，可能含聊天通道凭据，不覆盖）
  const cfgPath = join(o.root, "data", "config.json");
  let configCreated = false;
  if (!existsSync(cfgPath)) {
    mkdirSync(join(o.root, "data"), { recursive: true });
    writeFileSync(cfgPath, JSON.stringify({ hubUrl: p.hubUrl, deviceToken: o.token ?? "" }, null, 2) + "\n", "utf8");
    configCreated = true;
  }
  log(`synced core ${APP_VERSION} -> ${coreDir}${configCreated ? "（已生成 data\\config.json）" : ""}`);
  return { coreDir, exePath, files, startBat, configCreated };
}

export function coreVersionText(p: ProductConfig, files: { name: string; sha256: string }[]): string {
  return [`product ${p.id}`, `core ${APP_VERSION}`, `built ${new Date().toISOString()}`, "", ...files.map((f) => `${f.sha256}  ${f.name}`), ""].join("\r\n");
}

/** 分发包内容（不含终端）：产品文件（排除个人与开发文件，cfg 的 Key 清空）+ core\ + 新生成的 data\config.json */
export function collectReleaseFiles(root: string, p: ProductConfig, token: string | null): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  for (const rel of walk(root)) {
    const top = rel.split("/")[0]!.toLowerCase();
    if (RELEASE_EXCLUDE_TOP.has(top)) continue;
    if (!rel.includes("/") && rel.toLowerCase().endsWith(".zip")) continue;
    const abs = join(root, ...rel.split("/"));
    let bytes: Uint8Array = new Uint8Array(readFileSync(abs));
    if (rel.toLowerCase().endsWith(".cfg")) bytes = new TextEncoder().encode(blankKey(new TextDecoder().decode(bytes)));
    if (rel === "使用说明.txt") bytes = guideBytes(new TextDecoder().decode(bytes));
    files[rel] = bytes;
  }
  const coreDir = join(root, CORE_DIR);
  for (const name of [p.exeName, "conpty.dll", "OpenConsole.exe", "THIRD_PARTY_NOTICES.txt", CORE_VERSION_FILE]) {
    const abs = join(coreDir, name);
    if (!existsSync(abs)) throw new Error(`缺少 ${CORE_DIR}\\${name}，请先执行 product:sync`);
    files[`${CORE_DIR}/${name}`] = new Uint8Array(readFileSync(abs));
  }
  files["data/config.json"] = new TextEncoder().encode(JSON.stringify({ hubUrl: p.hubUrl, deviceToken: token ?? "" }, null, 2) + "\n");
  return files;
}

export async function releaseProduct(o: { root: string; token: string | null; date?: string; terminal?: { dir: string; files: Record<string, string> } | null; log?: (s: string) => void }): Promise<string[]> {
  const log = o.log ?? ((s: string) => console.log(s));
  const p = loadProductAt(o.root);
  const ver = readFileSync(join(o.root, CORE_DIR, CORE_VERSION_FILE), "utf8");
  if (!ver.includes(`core ${APP_VERSION}`)) throw new Error(`core 版本与当前源码 ${APP_VERSION} 不一致，请先执行 product:sync`);
  const date = o.date ?? new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const outDir = join(o.root, "release");
  mkdirSync(outDir, { recursive: true });
  const base = `${p.id}-${APP_VERSION}-${date}`;
  const files = collectReleaseFiles(o.root, p, o.token);
  const zip = join(outDir, `${base}.zip`);
  writeFileSync(zip, zipSync(files, { level: 6 }));
  const out = [zip];
  const term = o.terminal === undefined ? await fetchTerminal() : o.terminal;
  if (term) {
    const wt: Record<string, Uint8Array> = { ...files, [`${CORE_DIR}/THIRD_PARTY_NOTICES.txt`]: new TextEncoder().encode(noticeText(true)) };
    for (const rel of Object.keys(term.files)) wt[`${CORE_DIR}/${TERMINAL_DIR}/${rel}`] = new Uint8Array(readFileSync(join(term.dir, rel)));
    wt[`${CORE_DIR}/${TERMINAL_DIR}/.portable`] = new Uint8Array();
    const zipWt = join(outDir, `${base}-wt.zip`);
    writeFileSync(zipWt, zipSync(wt, { level: 6 }));
    out.push(zipWt);
  }
  for (const z of out) log(`zip ${z}  ${statSync(z).size} bytes  sha256 ${sha256(readFileSync(z))}`);
  return out;
}

export interface VerifyResult { fails: number; lines: string[] }

/** 检查一个产品分发 zip；runExe 为 true 时解压到临时目录实际运行 exe（--version、launch 的两种情况、daemon stop） */
export function verifyProductZip(o: { zip: string; root: string; token?: string | null; runExe?: boolean; claudeCmd?: string[] }): VerifyResult {
  const lines: string[] = [];
  let fails = 0;
  const ok = (name: string, pass: boolean, detail = "") => { lines.push(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); if (!pass) fails++; };
  const p = loadProductAt(o.root);
  const entries = unzipSync(new Uint8Array(readFileSync(o.zip)));
  const names = Object.keys(entries).filter((n) => !n.endsWith("/"));
  const isWt = /-wt\.zip$/i.test(o.zip);
  const has = (n: string) => names.includes(n);
  const tpl = (p.profile?.template ?? "").split(/[\\/]+/).join("/");
  const required = ["start.bat", PRODUCT_FILE, "data/config.json", ...["", "conpty.dll", "OpenConsole.exe", "THIRD_PARTY_NOTICES.txt", CORE_VERSION_FILE].map((n) => `${CORE_DIR}/${n || p.exeName}`), ...(tpl ? [tpl] : [])];
  const missing = required.filter((n) => !has(n));
  ok("必需文件齐全", missing.length === 0, missing.join(", "));
  const cfgs = names.filter((n) => n.toLowerCase().endsWith(".cfg"));
  if (p.profile) ok("模型档案恰好一个", cfgs.length === 1, cfgs.join(", "));
  const forbidden = names.filter((n) => {
    const top = n.split("/")[0]!.toLowerCase();
    if (n.startsWith("data/") && n !== "data/config.json") return true;
    if (!n.includes("/") && n.toLowerCase().endsWith(".zip")) return true;
    return ["launcher.config.ini", "temp", "history", "release", "project.md", "progress.md", ".gitignore"].includes(top);
  });
  ok("不含个人与开发文件", forbidden.length === 0, forbidden.slice(0, 5).join(", "));
  for (const c of cfgs) ok(`${c} 的 Key 为空`, (parseCfgLines(new TextDecoder().decode(entries[c]!).split(/\r?\n/)).key ?? "") === "");
  const liveKey = liveKeyOf(o.root, p);
  if (liveKey) {
    const needle = new TextEncoder().encode(liveKey);
    const leaked = names.filter((n) => Buffer.from(entries[n]!).includes(needle));
    ok("本机真实 Key 不在包内", leaked.length === 0, leaked.length ? `${leaked.length} 个文件` : "");
  } else ok("本机真实 Key 不在包内", true, "本机没有填写 Key，跳过比对");
  if (o.token) {
    const needle = new TextEncoder().encode(o.token);
    const where = names.filter((n) => Buffer.from(entries[n]!).includes(needle));
    ok("设备令牌只在 data/config.json", where.length === 1 && where[0] === "data/config.json", `出现在 ${where.length} 个文件`);
  }
  const cfg = JSON.parse(new TextDecoder().decode(entries["data/config.json"] ?? new Uint8Array())) as Record<string, unknown>;
  ok("data/config.json 只有 hubUrl 与 deviceToken", Object.keys(cfg).sort().join(",") === "deviceToken,hubUrl" && cfg.hubUrl === p.hubUrl);
  const bat = entries["start.bat"] ? new TextDecoder().decode(entries["start.bat"]) : "";
  ok("start.bat 只含 ASCII、CRLF、调用 launch", /^[\x00-\x7f]*$/.test(bat) && !/[^\r]\n/.test(bat) && bat.includes(`${CORE_DIR}\\${p.exeName}" launch`));
  const ver = entries[`${CORE_DIR}/${CORE_VERSION_FILE}`] ? new TextDecoder().decode(entries[`${CORE_DIR}/${CORE_VERSION_FILE}`]) : "";
  const hashLines = ver.split(/\r?\n/).filter((l) => /^[0-9a-f]{64}  /.test(l));
  const hashOk = hashLines.length >= 3 && hashLines.every((l) => {
    const [h, name] = l.split("  ") as [string, string];
    const e = entries[`${CORE_DIR}/${name}`];
    return name === "THIRD_PARTY_NOTICES.txt" ? !!e : !!e && sha256(e) === h;
  });
  ok("CORE_VERSION.txt 版本与哈希", ver.includes(`core ${APP_VERSION}`) && hashOk);
  try { parseProduct(JSON.parse(new TextDecoder().decode(entries[PRODUCT_FILE]!))); ok("product.json 有效", true); } catch (e) { ok("product.json 有效", false, String(e).slice(0, 120)); }
  if (isWt) ok("-wt 包带便携版终端", has(`${CORE_DIR}/${TERMINAL_DIR}/wt.exe`) && has(`${CORE_DIR}/${TERMINAL_DIR}/.portable`));
  else ok("不带终端的包里没有 terminal", !names.some((n) => n.startsWith(`${CORE_DIR}/${TERMINAL_DIR}/`)));

  if (o.runExe) {
    const dest = join(ROOT, "tmp", "product-verify", `${p.id}-${Date.now()}`);
    rmSync(dest, { recursive: true, force: true });
    for (const n of names) { const abs = join(dest, ...n.split("/")); mkdirSync(join(abs, ".."), { recursive: true }); writeFileSync(abs, entries[n]!); }
    const exe = join(dest, CORE_DIR, p.exeName);
    // 指向不可达的 Hub，避免在正式 Hub 上登记测试设备
    writeFileSync(join(dest, "data", "config.json"), JSON.stringify({ hubUrl: "ws://127.0.0.1:9/agent", deviceToken: "verify-token-0123456789abcdef" }), "utf8");
    const env: Record<string, string> = { ...(process.env as Record<string, string>) };
    delete env.CLAUDEDOCK_HOME;
    if (o.claudeCmd) env.CLAUDEDOCK_CLAUDE_CMD = JSON.stringify(o.claudeCmd);
    const run = (args: string[], input: string) => spawnSync(exe, args, { windowsHide: true, encoding: "utf8", input, timeout: 60000, env, cwd: dest });
    const v = run(["--version"], "");
    ok("exe --version", (v.stdout ?? "").trim() === APP_VERSION, (v.stdout ?? "").trim());
    const strip = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
    if (p.profile) {
      const fresh = run(["launch"], "x\n");
      ok("新解压的包：launch 提示 Key 未填写并退出码 1", fresh.status === 1 && strip(fresh.stdout ?? "").includes("key 未填写"), `exit ${fresh.status}`);
      const cfgRel = cfgs[0]!;
      const cfgAbs = join(dest, ...cfgRel.split("/"));
      writeFileSync(cfgAbs, readFileSync(cfgAbs, "utf8").replace(/^(\s*key\s*=).*$/im, "$1 verify-fake-key-0123456789"), "utf8");
    }
    const menu = run(["launch"], "0\n");
    const out = strip(menu.stdout ?? "");
    ok("launch 显示产品标题与目录菜单（编号列表模式），输入 0 退出", menu.status === 0 && out.includes(p.name) && out.includes("[1] ") && out.includes("已取消"), `exit ${menu.status}`);
    ok("数据写在 data\\（产品模式）", existsSync(join(dest, "data", "state", "identity.json")) && !existsSync(join(dest, CORE_DIR, "state")));
    const stop = run(["daemon", "stop"], "");
    ok("daemon stop", stop.status === 0, (stop.stdout ?? "").trim());
    try { rmSync(dest, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); } catch { /* ignore */ }
  }
  return { fails, lines };
}
