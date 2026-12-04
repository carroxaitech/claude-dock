import { test, expect, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addWorkDir, getLastWorkDir, listWorkDirs, setLastWorkDir, workDirStore } from "../src/workdirs";
import { tmpDir, cleanupDir } from "./util";
import { makeProduct } from "./util-product";

const base = tmpDir("p19s4");
afterAll(() => cleanupDir(base));

/**
 * yy-agent-launcher 原版 start.bat 中的 ini 相关代码，逐字摘录（种子内容、Read-IniFile、Get-WorkDirs、Add-WorkDir、Save-LastWorkDir），
 * 来源：yy 的 history/release-archives/yy-agent-launcher-pre-core-20261124 归档中的 start.bat 第 31–110 行。
 */
// 注意：Bun 转译时会把模板字面量里的非 ASCII 字符写成 \uXXXX，String.raw 拿到的就是转义后的文字，
// 所以唯一一行中文用占位符，拼好后再替换回去（替换后的内容与原版逐字相同）。
const SEED_COMMENT = "# yy-agent-launcher 启动器配置（与 start.bat 同级，可手动编辑）";
const ORIGINAL = String.raw`
if (-not (Test-Path $IniPath)) {
    $seed = @(
        '__SEED_COMMENT__'
        ''
        '[work_dirs]'
        '1 = D:\Project'
        ''
        '[state]'
        'last_work_dir = D:\Project'
    )
    [IO.File]::WriteAllLines($IniPath, $seed, (New-Object Text.UTF8Encoding($false)))
}

function Read-IniFile($path) {
    $data = [ordered]@{}
    $sec = ''
    foreach ($line in [IO.File]::ReadAllLines($path)) {
        $t = $line.Trim()
        if ($t -eq '' -or $t.StartsWith('#') -or $t.StartsWith(';')) { continue }
        if ($t -match '^\[(.+)\]$') { $sec = $Matches[1]; $data[$sec] = [ordered]@{}; continue }
        $i = $t.IndexOf('=')
        if ($i -ge 1 -and $sec -ne '') { $data[$sec][$t.Substring(0, $i).Trim()] = $t.Substring($i + 1).Trim() }
    }
    return $data
}
$ini = Read-IniFile $IniPath

function Get-WorkDirs {
    $dirs = [ordered]@{}
    if ($ini.Contains('work_dirs')) {
        foreach ($k in @($ini['work_dirs'].Keys)) { $dirs[$k] = $ini['work_dirs'][$k] }
    }
    return $dirs
}

function Add-WorkDir($path) {
    $lines = [Collections.Generic.List[string]]([IO.File]::ReadAllLines($IniPath))
    $inWD = $false; $maxId = 0
    foreach ($l in $lines) {
        $t = $l.Trim()
        if ($t -match '^\[(.+)\]$') { $inWD = ($Matches[1] -eq 'work_dirs'); continue }
        if ($inWD -and $t -match '^(\d+)\s*=') { $n = [int]$Matches[1]; if ($n -gt $maxId) { $maxId = $n } }
    }
    $newId = $maxId + 1
    $entry = "$newId = $path"
    $inserted = $false
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i].Trim() -eq '[state]') { $lines.Insert($i, $entry); $inserted = $true; break }
    }
    if (-not $inserted) { $lines.Add($entry) }
    [IO.File]::WriteAllLines($IniPath, $lines, (New-Object Text.UTF8Encoding($false)))
    if (-not $ini.Contains('work_dirs')) { $ini['work_dirs'] = [ordered]@{} }
    $ini['work_dirs']["$newId"] = $path
}

function Save-LastWorkDir($path) {
    $lines = [Collections.Generic.List[string]]([IO.File]::ReadAllLines($IniPath))
    $inState = $false; $set = $false; $stateIdx = -1
    for ($i = 0; $i -lt $lines.Count; $i++) {
        $t = $lines[$i].Trim()
        if ($t -match '^\[(.+)\]$') {
            $inState = ($Matches[1] -eq 'state')
            if ($inState) { $stateIdx = $i }
            continue
        }
        if ($inState -and $t -match '^last_work_dir\s*=') { $lines[$i] = "last_work_dir = $path"; $set = $true }
    }
    if (-not $set) {
        if ($stateIdx -ge 0) { $lines.Insert($stateIdx + 1, "last_work_dir = $path") }
        else { $lines.Add(''); $lines.Add('[state]'); $lines.Add("last_work_dir = $path") }
    }
    [IO.File]::WriteAllLines($IniPath, $lines, (New-Object Text.UTF8Encoding($false)))
}
`;

type Op = { kind: "add" | "last"; path: string };

/** 用 Windows PowerShell 5.1（与原版 start.bat 相同）执行原版代码，返回执行后的目录列表与上次目录 */
function runOriginal(iniPath: string, ops: Op[]): { dirs: string[]; last: string } {
  const harness = [
    "$ErrorActionPreference = 'Stop'",
    "$IniPath = $env:T_INI",
    ORIGINAL.replace("__SEED_COMMENT__", SEED_COMMENT),
    "foreach ($op in (ConvertFrom-Json $env:T_OPS)) { if ($op.kind -eq 'add') { Add-WorkDir $op.path } else { Save-LastWorkDir $op.path } }",
    "$ini = Read-IniFile $IniPath",
    "$wd = Get-WorkDirs",
    "$last = ''",
    "if ($ini.Contains('state') -and $ini['state'].Contains('last_work_dir')) { $last = [string]$ini['state']['last_work_dir'] }",
    "$res = @{ dirs = @($wd.Values | ForEach-Object { [string]$_ }); last = $last }",
    "[IO.File]::WriteAllText($env:T_OUT, (ConvertTo-Json $res -Compress), (New-Object Text.UTF8Encoding($false)))",
  ].join("\r\n");
  const ps1 = `${iniPath}.harness.ps1`;
  writeFileSync(ps1, "\uFEFF" + harness, "utf8");
  const out = `${iniPath}.out.json`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1], {
    windowsHide: true, encoding: "utf8", env: { ...process.env, T_INI: iniPath, T_OPS: JSON.stringify(ops), T_OUT: out },
  });
  if (r.status !== 0) throw new Error(`powershell failed: ${r.stderr}`);
  const res = JSON.parse(readFileSync(out, "utf8")) as { dirs: string[] | string | null; last: string };
  const dirs = res.dirs === null ? [] : Array.isArray(res.dirs) ? res.dirs : [res.dirs];
  return { dirs, last: res.last ?? "" };
}

/** 同一份初始 ini 分别交给原版与新实现，比较执行后的文件字节、目录列表与上次目录 */
function compare(name: string, initial: string | null, ops: Op[]): void {
  const fOurs = makeProduct(join(base, `${name}-ours`), { iniLines: null });
  const fOrig = join(base, `${name}-orig.ini`);
  if (initial !== null) { writeFileSync(fOurs.iniPath, initial, "utf8"); writeFileSync(fOrig, initial, "utf8"); }
  const orig = runOriginal(fOrig, ops);
  const store = workDirStore(fOurs.home);
  expect(store.mode).toBe("ini");
  // 新实现：listWorkDirs 只读不建文件；第一次写操作时与原版一样先按种子内容生成
  for (const op of ops) { if (op.kind === "add") addWorkDir(fOurs.home, op.path, store); else setLastWorkDir(fOurs.home, op.path, store); }
  if (ops.length === 0 && initial === null) copyFileSync(fOrig, fOurs.iniPath); // 原版启动即生成种子；新实现由写操作生成，此处只比较内容
  expect(Buffer.compare(readFileSync(fOurs.iniPath), readFileSync(fOrig))).toBe(0);
  expect(listWorkDirs(fOurs.home, store)).toEqual(orig.dirs);
  expect(getLastWorkDir(fOurs.home, store)).toBe(orig.last);
}

const CRLF = (lines: string[]) => lines.map((l) => l + "\r\n").join("");

test("P19-S4 缺少 ini：种子内容 + 新增中文路径 + 设置上次目录，与原版逐字节一致", () => {
  compare("seed", null, [{ kind: "add", path: "E:\\work\\新目录 带空格" }, { kind: "last", path: "E:\\work\\新目录 带空格" }]);
}, 30000);

test("P19-S4 用户式 ini（多行注释、空行、编号不连续）：新增两次、设置上次目录", () => {
  const ini = CRLF([
    "# yy-agent-launcher 启动器配置（与 start.bat 同级，可手动编辑）",
    "# [work_dirs] 可选工作路径列表",
    "# [state] 由启动器自动维护，记录上次选择",
    "",
    "[work_dirs]",
    "",
    "2 = D:\\Project",
    "10 = D:\\Project\\yy",
    "[state]",
    "last_work_dir = D:\\Project",
  ]);
  compare("user", ini, [{ kind: "add", path: "C:\\a" }, { kind: "add", path: "C:\\b" }, { kind: "last", path: "C:\\b" }]);
}, 30000);

test("P19-S4 没有 [state] 段、LF 换行、带 BOM：新增追加到末尾，上次目录追加整段", () => {
  compare("nostate", "\uFEFF[work_dirs]\n1 = C:\\x\n", [{ kind: "add", path: "C:\\y" }, { kind: "last", path: "C:\\y" }]);
}, 30000);

test("P19-S4 大写节名、紧凑写法、Agent 默认保存为空值", () => {
  compare("upper", CRLF(["[WORK_DIRS]", "1=C:\\x", "", "[STATE]", "LAST_WORK_DIR=C:\\x", "; 注释"]), [{ kind: "last", path: "" }, { kind: "add", path: "C:\\z" }]);
}, 30000);

test("P19-S4 只读不写：listWorkDirs / getLastWorkDir 不创建文件；缺文件时按种子内容返回", () => {
  const f = makeProduct(join(base, "ro"), { iniLines: null });
  expect(listWorkDirs(f.home)).toEqual(["D:\\Project"]);
  expect(getLastWorkDir(f.home)).toBe("D:\\Project");
  expect(existsSync(f.iniPath)).toBe(false);
});
