import { test, expect } from "bun:test";
import { join } from "node:path";
import { APP_VERSION } from "../src/main-shared";

const main = join(import.meta.dir, "..", "src", "main.ts");
function cli(args: string[]) {
  const r = Bun.spawnSync([process.execPath, main, ...args]);
  return { code: r.exitCode, out: new TextDecoder().decode(r.stdout).trim(), err: new TextDecoder().decode(r.stderr).trim() };
}
test("--version 输出当前版本号", () => {
  const r = cli(["--version"]);
  expect(r.code).toBe(0);
  expect(r.out).toBe(APP_VERSION);
});
test("未知命令退出码 2 并输出帮助", () => {
  const r = cli(["nope-cmd"]);
  expect(r.code).toBe(2);
  expect(r.err + r.out).toContain("Usage:");
});
test("selftest 与已知命令框架", () => {
  expect(cli(["selftest"]).code).toBe(0);
  // daemon 已在 P6-S5 实现（前台常驻），此处不再以退出码断言，改由 daemon-daemon.test.ts 覆盖
  expect(cli(["--help"]).code).toBe(0);
});
