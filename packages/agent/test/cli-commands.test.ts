import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/main";
import { loadConfig } from "../src/config";
import { saveLocal } from "../src/identity";
import { createLocalServer } from "../src/daemon/local-server";
import { iniAddWorkDirLines, iniRemoveWorkDirLines, INI_SEED_LINES, iniWorkDirs, parseIni } from "../src/ini";

const mainPath = join(import.meta.dir, "..", "src", "main.ts");
const tmpDirs: string[] = [];

function mkHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "cd-cli-"));
  tmpDirs.push(dir);
  return dir;
}

function runCli(home: string, args: string[]) {
  const r = Bun.spawnSync([process.execPath, mainPath, ...args], {
    env: { ...process.env, CLAUDEDOCK_HOME: home },
  });
  return {
    code: r.exitCode,
    out: new TextDecoder().decode(r.stdout).trim(),
    err: new TextDecoder().decode(r.stderr).trim(),
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("parseArgs 布尔标志不吞位置参数", () => {
  test("--create 在路径前时正确保留位置参数", () => {
    const p = parseArgs(["workdir", "add", "--create", "/tmp/work"]);
    expect(p.command).toBe("workdir");
    expect(p.args).toEqual(["add", "/tmp/work"]);
    expect(p.flags.create).toBe(true);
  });
  test("--json / --clear-mirror 不吞后续参数", () => {
    const p = parseArgs(["hub", "set", "--clear-mirror", "--name", "VPS-A"]);
    expect(p.flags["clear-mirror"]).toBe(true);
    expect(p.flags.name).toBe("VPS-A");
  });
});

describe("workdir 独立子命令", () => {
  test("list / add(--create) / 去重 / remove(按序号与路径)", () => {
    const home = mkHome();
    const d1 = join(home, "proj-a");
    const d2 = join(home, "proj-b");

    expect(runCli(home, ["workdir", "list", "--json"]).out).toBe(JSON.stringify({ mode: "config", workDirs: [] }));

    const add1 = runCli(home, ["workdir", "add", "--create", d1]);
    expect(add1.code).toBe(0);
    expect(existsSync(d1)).toBe(true);

    // 重复添加幂等成功
    const addDup = runCli(home, ["workdir", "add", d1]);
    expect(addDup.code).toBe(0);
    expect(addDup.out).toContain("已存在");

    expect(runCli(home, ["workdir", "add", d2]).code).toBe(0);
    const list = JSON.parse(runCli(home, ["workdir", "list", "--json"]).out) as { workDirs: string[] };
    expect(list.workDirs).toEqual([d1, d2]);

    // 按序号移除第 1 个
    expect(runCli(home, ["workdir", "remove", "1"]).code).toBe(0);
    expect(loadConfig(home).workDirs).toEqual([d2]);

    // 按路径移除第 2 个
    expect(runCli(home, ["workdir", "remove", d2]).code).toBe(0);
    expect(loadConfig(home).workDirs).toEqual([]);

    // 移除不存在项返回 1
    expect(runCli(home, ["workdir", "remove", "99"]).code).toBe(1);
  });

  test("iniRemoveWorkDirLines 可按路径移除条目", () => {
    const lines = iniAddWorkDirLines(INI_SEED_LINES, "D:\\Work");
    const after = iniRemoveWorkDirLines(lines, "d:\\work");
    const dirs = iniWorkDirs(parseIni(after)).map((x) => x.path);
    expect(dirs).toEqual(["D:\\Project"]);
  });
});

describe("hub 独立子命令", () => {
  test("set 与 status 正确落盘且绝不回显 deviceToken", () => {
    const home = mkHome();
    const secretTok = "tok_test_super_secret_1234567890";

    const setRes = runCli(home, [
      "hub", "set",
      "--url", "wss://dock.test.local/agent",
      "--token", secretTok,
      "--name", "Linux-VPS",
      "--launcher", "tmux",
      "--mirror", "https://mirror.test.local/",
      "--allow-any-dir", "true",
    ]);
    expect(setRes.code).toBe(0);
    expect(setRes.out).not.toContain(secretTok);

    const cfg = loadConfig(home);
    expect(cfg.hubUrl).toBe("wss://dock.test.local/agent");
    expect(cfg.deviceToken).toBe(secretTok);
    expect(cfg.deviceName).toBe("Linux-VPS");
    expect(cfg.launcher).toBe("tmux");
    expect(cfg.updateMirror).toBe("https://mirror.test.local/");
    expect(cfg.allowAnyDir).toBe(true);

    const stRes = runCli(home, ["hub", "status", "--json"]);
    expect(stRes.code).toBe(0);
    expect(stRes.out).not.toContain(secretTok);
    const st = JSON.parse(stRes.out) as Record<string, unknown>;
    expect(st.configured).toBe(true);
    expect(st.tokenConfigured).toBe(true);
    expect(st.launcher).toBe("tmux");

    // 清空镜像
    expect(runCli(home, ["hub", "set", "--clear-mirror"]).code).toBe(0);
    expect(loadConfig(home).updateMirror).toBe("");

    // 参数校验失败返回 2
    expect(runCli(home, ["hub", "set", "--url", "http://bad"]).code).toBe(2);
    expect(runCli(home, ["hub", "set", "--token", "short"]).code).toBe(2);
    expect(runCli(home, ["hub", "set", "--launcher", "invalid"]).code).toBe(2);
  });
});

describe("channel 独立子命令", () => {
  test("set-feishu / set-telegram / bind-code / disable 落盘且不回显密钥", () => {
    const home = mkHome();
    const feishuSec = "fs_secret_abcdef0123456789";
    const tgTok = "123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOO";

    // 未配置时 bind-code 失败
    expect(runCli(home, ["channel", "bind-code"]).code).toBe(1);

    const fsRes = runCli(home, ["channel", "set-feishu", "--app-id", "cli_a1b2c3d4", "--app-secret", feishuSec]);
    expect(fsRes.code).toBe(0);
    expect(fsRes.out).not.toContain(feishuSec);
    expect(fsRes.out).toContain("/bind ");

    const tgRes = runCli(home, ["channel", "set-telegram", "--token", tgTok, "--proxy", "http://127.0.0.1:7890"]);
    expect(tgRes.code).toBe(0);
    expect(tgRes.out).not.toContain(tgTok);
    expect(tgRes.out).toContain("/bind ");

    const st = JSON.parse(runCli(home, ["channel", "status", "--json"]).out) as {
      feishu: { configured: boolean; bound: boolean };
      telegram: { configured: boolean; bound: boolean };
    };
    expect(st.feishu.configured).toBe(true);
    expect(st.telegram.configured).toBe(true);

    const bc = JSON.parse(runCli(home, ["channel", "bind-code", "--json"]).out) as { code: string; command: string };
    expect(bc.code.length).toBeGreaterThanOrEqual(6);
    expect(bc.command).toBe(`/bind ${bc.code}`);

    expect(runCli(home, ["channel", "disable", "telegram"]).code).toBe(0);
    expect(loadConfig(home).channels.telegram.enabled).toBe(false);

    // 非法格式返回 2
    expect(runCli(home, ["channel", "set-feishu", "--app-id", "bad", "--app-secret", feishuSec]).code).toBe(2);
    expect(runCli(home, ["channel", "set-telegram", "--token", "bad"]).code).toBe(2);
  });
});

describe("sessions 独立子命令与 /local/sessions 接口", () => {
  async function runCliAsync(home: string, args: string[]) {
    const proc = Bun.spawn([process.execPath, mainPath, ...args], {
      env: { ...process.env, CLAUDEDOCK_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out: out.trim(), err: err.trim() };
  }

  test("守护进程未运行时正常返回空列表，运行时返回会话详情", async () => {
    const home = mkHome();
    const empty = await runCliAsync(home, ["sessions", "--json"]);
    expect(empty.code).toBe(0);
    expect(empty.out).toBe("[]");

    const secret = "a".repeat(64);
    const srv = createLocalServer({
      secret,
      preferredPort: 0,
      handlers: {
        getHealth: () => ({ hub: "connected", sessions: 1 }),
        getSessions: () => [
          {
            sessionId: "abc12345-6789-0000-0000-000000000000",
            cwd: "/home/claudedock/workspace",
            title: "workspace",
            topic: "整理文档",
            origin: "phone",
            startedAt: Date.now(),
            state: { phase: "idle", since: Date.now() },
            pendingDecisions: 0,
            lastSeq: 1,
          },
        ],
      },
    });
    try {
      saveLocal(home, { port: srv.port, secret });
      const res = await runCliAsync(home, ["sessions", "--json"]);
      expect(res.code).toBe(0);
      const list = JSON.parse(res.out) as Array<{ sessionId: string; cwd: string; state: { phase: string } }>;
      expect(list.length).toBe(1);
      expect(list[0]?.sessionId).toBe("abc12345-6789-0000-0000-000000000000");
      expect(list[0]?.cwd).toBe("/home/claudedock/workspace");
      expect(list[0]?.state.phase).toBe("idle");

      const text = await runCliAsync(home, ["sessions"]);
      expect(text.code).toBe(0);
      expect(text.out).toContain("abc12345-6789-0000-0000-000000000000");
      expect(text.out).toContain("[idle]");
      expect(text.out).toContain("整理文档");
    } finally {
      srv.stop();
    }
  });
});
