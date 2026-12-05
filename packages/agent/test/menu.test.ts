import { test, expect, afterAll } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_VERSION } from "../src/main-shared";
import { createLineReader, parseMenuChoice, runMenu, type MenuIO } from "../src/menu/menu";
import { tmpDir, cleanupDir } from "./util";

const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));

test("P11-S4 menu：输入解析（编号/字母/未知）", () => {
  expect(parseMenuChoice("1", 2)).toEqual({ action: "open", index: 0 });
  expect(parseMenuChoice(" 2 ", 2)).toEqual({ action: "open", index: 1 });
  expect(parseMenuChoice("3", 2).action).toBe("noop");
  expect(parseMenuChoice("a", 2)).toEqual({ action: "add" });
  expect(parseMenuChoice("p", 2)).toEqual({ action: "inputPath" });
  expect(parseMenuChoice("c", 2)).toEqual({ action: "continueLast" });
  expect(parseMenuChoice("q", 2)).toEqual({ action: "qr" });
  expect(parseMenuChoice("r", 2)).toEqual({ action: "rotate" });
  expect(parseMenuChoice("s", 2)).toEqual({ action: "autostart" });
  expect(parseMenuChoice("d", 2)).toEqual({ action: "doctor" });
  expect(parseMenuChoice("x", 2)).toEqual({ action: "exit" });
  expect(parseMenuChoice("", 2).action).toBe("noop");
  expect(parseMenuChoice("zz", 2).action).toBe("noop");
});

test("P11-S4 menu：假 IO 驱动打开会话与退出", async () => {
  const home = tmpDir("menu"); dirs.push(home);
  const workDir = join(home, "proj"); mkdirSync(workDir, { recursive: true });
  const cfgDir = join(home, "cfghome"); mkdirSync(cfgDir, { recursive: true });
  // runMenu 用 home 读 config：直接在 home 根写 config.json
  writeFileSync(join(home, "config.json"), JSON.stringify({
    hubUrl: "ws://127.0.0.1:9/agent", deviceToken: "x".repeat(24), deviceName: "menu-pc",
    workDirs: [workDir], allowAnyDir: true, launcher: "test-inline", e2e: false,
  }), "utf8");
  const printed: string[] = [];
  const inputs = ["1", "z", "x"];
  let i = 0;
  const io: MenuIO = {
    print: (l) => printed.push(l),
    readLine: async () => inputs[i++] ?? null,
  };
  const opened: Array<{ cwd: string; cont: boolean }> = [];
  const code = await runMenu({
    home, io,
    ensureDaemonFn: async () => true,
    openSession: async (_h, cwd, cont) => { opened.push({ cwd, cont }); return { ok: true, sessionId: "sess-1" }; },
    qrTextFn: async () => "QR",
  });
  expect(code).toBe(0);
  expect(printed.join("\n")).toContain(`Claude Dock ${APP_VERSION}`);
  expect(printed.join("\n")).toContain("访问链接：");
  expect(opened).toEqual([{ cwd: workDir, cont: false }]);
  expect(printed.some((l) => l.includes("已打开会话"))).toBe(true);
});

test("P17-S2 menu：生产调用（不注入 isFirstRun）首次运行显示二维码，之后不再显示", async () => {
  const home = tmpDir("menu-qr"); dirs.push(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({
    hubUrl: "ws://127.0.0.1:9/agent", deviceToken: "x".repeat(24), deviceName: "menu-pc",
    workDirs: [], allowAnyDir: false, launcher: "test-inline", e2e: false,
  }), "utf8");
  const run = async () => {
    const printed: string[] = [];
    const code = await runMenu({ home, io: { print: (l) => printed.push(l), readLine: async () => "x" }, ensureDaemonFn: async () => true, qrTextFn: async () => "QR-CODE" });
    expect(code).toBe(0);
    return printed;
  };
  expect((await run()).includes("QR-CODE")).toBe(true);
  expect((await run()).includes("QR-CODE")).toBe(false);
});

test("P17 menu：逐行读取只注册一次监听器；Ctrl+C 只取消当前行；接口关闭后返回 null 而不抛出", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeRl extends EventEmitter {
    closed = false;
    cb: ((a: string) => void) | null = null;
    question(_p: string, cb: (a: string) => void) {
      if (this.closed) { const e = new Error("readline was closed"); (e as { code?: string }).code = "ERR_USE_AFTER_CLOSE"; throw e; }
      this.cb = cb;
    }
    answer(s: string) { const c = this.cb; this.cb = null; c?.(s); }
    close() { this.closed = true; this.emit("close"); }
  }
  const rl = new FakeRl();
  const printed: string[] = [];
  const read = createLineReader(rl, (l) => printed.push(l));
  for (let i = 0; i < 15; i++) { const p = read("> "); rl.answer(`line${i}`); expect(await p).toBe(`line${i}`); }
  expect(rl.listenerCount("close")).toBe(1);
  expect(rl.listenerCount("SIGINT")).toBe(1);
  const p1 = read("> ");
  rl.emit("SIGINT");
  expect(await p1).toBe("");
  expect(printed.some((l) => l.includes("x"))).toBe(true);
  const p2 = read("> ");
  rl.close();
  expect(await p2).toBeNull();
  expect(await read("> ")).toBeNull();
});
