import { test, expect, afterAll } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../src/atomic-write";
import { tmpDir, cleanupDir } from "./util";

const dir = tmpDir("p19s1");
afterAll(() => cleanupDir(dir));

/** 另起 PowerShell，以只允许读共享（不允许删除）的方式打开文件 holdMs 毫秒；返回已打开后的子进程 */
async function holdFile(file: string, holdMs: number): Promise<ChildProcess> {
  const script = `$f=[IO.File]::Open('${file.replace(/'/g, "''")}','Open','Read','Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Milliseconds ${holdMs}; $f.Close()`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("holder not ready")), 15000);
    child.stdout!.on("data", (b: Buffer) => { if (b.toString().includes("held")) { clearTimeout(t); resolve(); } });
    child.on("exit", (code) => { clearTimeout(t); reject(new Error(`holder exited ${code}`)); });
  });
  return child;
}
const leftoverTmp = (d: string) => readdirSync(d).filter((n) => n.endsWith(".tmp"));
/** 结束占用进程并等它真正退出（句柄释放后才能删除测试目录） */
async function release(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try { child.kill(); } catch { /* ignore */ }
  await Promise.race([exited, Bun.sleep(5000)]);
}

test("P19-S1 正常写入：内容正确、没有残留临时文件", () => {
  const f = join(dir, "a", "plain.json");
  expect(atomicWriteFileSync(f, '{"x":1}').retries).toBe(0);
  expect(readFileSync(f, "utf8")).toBe('{"x":1}');
  atomicWriteFileSync(f, '{"x":2}');
  expect(readFileSync(f, "utf8")).toBe('{"x":2}');
  expect(leftoverTmp(join(dir, "a"))).toEqual([]);
});

test("P19-S1 目标文件被其他进程短暂占用：重试后写入成功", async () => {
  const f = join(dir, "held.json");
  writeFileSync(f, "old");
  const holder = await holdFile(f, 400);
  try {
    const r = atomicWriteFileSync(f, "new-content");
    expect(r.retries).toBeGreaterThan(0);
    expect(readFileSync(f, "utf8")).toBe("new-content");
    expect(leftoverTmp(dir)).toEqual([]);
  } finally { await release(holder); }
}, 20000);

test("P19-S1 一直被占用：最终抛出原错误，不留临时文件", async () => {
  const f = join(dir, "stuck.json");
  writeFileSync(f, "old");
  const holder = await holdFile(f, 8000);
  try {
    let err: { code?: string } | null = null;
    const t0 = Date.now();
    try { atomicWriteFileSync(f, "never"); } catch (e) { err = e as { code?: string }; }
    const took = Date.now() - t0;
    expect(err).not.toBeNull();
    expect(["EPERM", "EBUSY", "EACCES"]).toContain(err!.code ?? "");
    expect(took).toBeGreaterThan(2000);
    expect(took).toBeLessThan(6000);
    expect(readFileSync(f, "utf8")).toBe("old");
    expect(leftoverTmp(dir)).toEqual([]);
  } finally { await release(holder); }
}, 20000);

test("P19-S1 源码中写临时文件再改名的地方都改用 atomicWriteFileSync", () => {
  const srcDir = join(import.meta.dir, "..", "src");
  for (const f of ["identity.ts", "config.ts"]) {
    const s = readFileSync(join(srcDir, f), "utf8");
    expect(s).not.toContain("renameSync");
    expect(s).toContain("atomicWriteFileSync");
  }
  expect(existsSync(join(srcDir, "atomic-write.ts"))).toBe(true);
});
