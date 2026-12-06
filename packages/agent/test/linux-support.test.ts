import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveClaude } from "../src/claude-path";
import { DEFAULT_CONFIG } from "../src/config";
import { autostartOff, autostartOn, autostartStatus, buildSystemdUnit } from "../src/daemon/autostart";
import { buildTmuxArgs, Launcher, tmuxSessionName, type WindowLaunch } from "../src/daemon/launcher";
import { terminalCheckDetail } from "../src/doctor";
import { computeFingerprint } from "../src/identity";
import { parseMenuChoice } from "../src/menu/menu";
import { cleanupDir, tmpDir } from "./util";

const root = tmpDir("linux-support");
afterAll(() => cleanupDir(root));

describe("Linux VPS Agent 核心适配", () => {
  test("resolveClaude 在 Linux 下优先 which claude 并回退常见安装路径", () => {
    const r1 = resolveClaude({
      platform: "linux",
      claudeCmd: [],
      where: (n) => (n === "claude" ? ["/usr/local/bin/claude"] : []),
      exists: () => false,
      runVersion: () => "2.1.322 (Claude Code)",
    });
    expect(r1.cmd).toEqual(["/usr/local/bin/claude"]);
    expect(r1.version).toBe("2.1.322 (Claude Code)");

    const r2 = resolveClaude({
      platform: "linux",
      claudeCmd: [],
      where: () => [],
      userProfile: "/home/alice",
      exists: (p) => p.replace(/\\/g, "/") === "/home/alice/.local/bin/claude",
      runVersion: () => undefined,
    });
    expect(r2.cmd[0]!.replace(/\\/g, "/")).toBe("/home/alice/.local/bin/claude");
  });

  test("Launcher 在 Linux 下默认 auto 优先 tmux、无 tmux 自动退回 headless，且支持显式 headless", async () => {
    const work = join(root, "work");
    mkdirSync(work, { recursive: true });
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });

    const launched: WindowLaunch[] = [];
    const seen = new Set<string>();
    const mkLauncher = (launcher: "auto" | "tmux" | "headless", hasTmux: boolean) =>
      new Launcher({
        home,
        config: { ...structuredClone(DEFAULT_CONFIG), workDirs: [work], launcher },
        hasSession: (id) => seen.has(id),
        platform: "linux",
        which: (n) => (hasTmux && n === "tmux" ? "/usr/bin/tmux" : null),
        selfCmd: ["/usr/local/bin/claudedock"],
        envVars: { CLAUDEDOCK_TEST: "1" },
        checkClaude: () => null,
        checkProfile: () => null,
        execWindow: (w) => {
          launched.push(w);
          // 模拟宿主迅速上报 hello
          if (w.kind === "tmux" || w.kind === "headless") {
            const idx = w.argv.indexOf("--host-id");
            if (idx >= 0 && w.argv[idx + 1]) seen.add(w.argv[idx + 1]!);
          }
        },
      });

    // 1) auto + 有 tmux → 优先走 tmux
    const rTmux = await mkLauncher("auto", true).open({ cwd: work, continueLast: false, origin: "phone" });
    expect(rTmux.ok).toBe(true);
    const l1 = launched.at(-1)!;
    expect(l1.kind).toBe("tmux");
    if (l1.kind === "tmux") {
      expect(l1.sessionName).toBe(tmuxSessionName(rTmux.ok ? rTmux.sessionId : ""));
      expect(l1.argv).toContain("new-session");
      expect(l1.argv).toContain("-d");
      expect(l1.argv.some((a) => a.startsWith("CLAUDEDOCK_HOME="))).toBe(true);
    }

    // 2) auto + 无 tmux → 自动降级 headless
    const rAutoHeadless = await mkLauncher("auto", false).open({ cwd: work, continueLast: true, origin: "phone" });
    expect(rAutoHeadless.ok).toBe(true);
    const l2 = launched.at(-1)!;
    expect(l2.kind).toBe("headless");
    if (l2.kind === "headless") {
      expect(l2.exe).toBe("/usr/local/bin/claudedock");
      expect(l2.argv).toContain("--continue");
    }

    // 3) 显式 headless → 即使有 tmux 也走 headless
    const rExplicitHeadless = await mkLauncher("headless", true).open({ cwd: work, continueLast: false, origin: "pc" });
    expect(rExplicitHeadless.ok).toBe(true);
    expect(launched.at(-1)!.kind).toBe("headless");

    const args = buildTmuxArgs({
      sessionName: "cd-12345678",
      cwd: "/home/u/proj",
      selfCmd: ["/usr/local/bin/claudedock"],
      sessionArgs: ["session", "--host-id", "12345678"],
      env: { CLAUDEDOCK_HOME: "/home/u/.claudedock", UNRELATED: "skip" },
    });
    expect(args).toContain("CLAUDEDOCK_HOME=/home/u/.claudedock");
    expect(args.some((x) => x.includes("UNRELATED"))).toBe(false);
  });

  test("Linux systemd 自启单元生成、开启/状态/关闭与 doctor/指纹/菜单热键", () => {
    const unitDir = join(root, "systemd");
    const on = autostartOn({ dir: unitDir, selfCmd: ["/usr/local/bin/claudedock"], home: "/home/u/.claudedock", platform: "linux", skipSystemctl: true });
    expect(existsSync(on.path)).toBe(true);
    expect(on.path.endsWith("claudedock-agent.service")).toBe(true);
    const text = readFileSync(on.path, "utf8");
    expect(text).toContain("ExecStart=/usr/local/bin/claudedock daemon");
    expect(text).toContain('Environment="CLAUDEDOCK_HOME=/home/u/.claudedock"');
    expect(text).toContain("Restart=always");
    expect(autostartStatus({ dir: unitDir, platform: "linux" }).enabled).toBe(true);

    const off = autostartOff({ dir: unitDir, platform: "linux", skipSystemctl: true });
    expect(off.removed).toBe(true);
    expect(autostartStatus({ dir: unitDir, platform: "linux" }).enabled).toBe(false);

    const unit = buildSystemdUnit(["/opt/claude dock/claudedock"], "/opt/claude dock");
    expect(unit).toContain('ExecStart="/opt/claude dock/claudedock" daemon');

    expect(terminalCheckDetail("auto", null, "linux", true).detail).toContain("tmux");
    expect(terminalCheckDetail("auto", null, "linux", false).hint).toBe(true);
    expect(terminalCheckDetail("headless", null, "linux", false).hint).toBe(false);

    const fp = computeFingerprint(undefined, "linux");
    expect(fp).toMatch(/^[0-9a-f]{64}$/);

    expect(parseMenuChoice("h", 0)).toEqual({ action: "hub" });
    expect(parseMenuChoice("u", 0)).toEqual({ action: "update" });
  });
});
