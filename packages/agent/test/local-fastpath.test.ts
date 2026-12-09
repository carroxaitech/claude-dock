import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG, isAnyChannelEnabled, isRemoteEnabled } from "../src/config";
import { buildLocalDirectCmdText } from "../src/daemon/launcher";
import { keyReaderFromList } from "../src/menu/keys";
import { phoneStatusText, runLaunch, type LaunchIO } from "../src/menu/launch";
import { runMenu, type MenuIO } from "../src/menu/menu";
import { cleanupDir, tmpDir } from "./util";
import { makeProduct } from "./util-product";

const base = tmpDir("local-fastpath");
afterAll(() => cleanupDir(base));

describe("纯本地秒开模式（无 Hub 且无聊天通道）", () => {
  test("isAnyChannelEnabled / isRemoteEnabled 精确判定远程开关", () => {
    expect(isAnyChannelEnabled(DEFAULT_CONFIG)).toBe(false);
    expect(isRemoteEnabled(DEFAULT_CONFIG)).toBe(false);
    expect(isRemoteEnabled({ ...DEFAULT_CONFIG, hubUrl: "", deviceToken: "" })).toBe(false);
    expect(isRemoteEnabled({ ...DEFAULT_CONFIG, hubUrl: "wss://dock.example.com/agent", deviceToken: "tok" })).toBe(false);
    expect(isRemoteEnabled({ ...DEFAULT_CONFIG, hubUrl: "wss://real.example.net/agent", deviceToken: "tok" })).toBe(true);
    expect(isRemoteEnabled({
      ...DEFAULT_CONFIG,
      channels: {
        telegram: { enabled: true, botToken: "", proxy: "" },
        feishu: { enabled: false, appId: "", appSecret: "" },
      },
    })).toBe(false);
    expect(isRemoteEnabled({
      ...DEFAULT_CONFIG,
      channels: {
        telegram: { enabled: true, botToken: "123:abc", proxy: "" },
        feishu: { enabled: false, appId: "", appSecret: "" },
      },
    })).toBe(true);
    expect(isRemoteEnabled({
      ...DEFAULT_CONFIG,
      channels: {
        telegram: { enabled: false, botToken: "", proxy: "" },
        feishu: { enabled: true, appId: "cli_1", appSecret: "sec_1" },
      },
    })).toBe(true);
  });

  test("buildLocalDirectCmdText 清理代理变量、注入环境并在退出后清理临时 settings", () => {
    const cmd = buildLocalDirectCmdText({
      cwd: "D:\\Work",
      claudeCmd: ["claude.exe"],
      claudeArgs: ["--dangerously-skip-permissions", "--model", "yy-claude", "--settings", "C:\\tmp\\s.json"],
      clearProxyEnv: true,
      extraEnv: { FOO: "bar" },
      tempSettingsPath: "C:\\tmp\\s.json",
    });
    expect(cmd).toContain("Remove-Item Env:HTTP_PROXY");
    expect(cmd).toContain("Remove-Item Env:HTTPS_PROXY");
    expect(cmd).toContain("$env:FOO='bar'");
    expect(cmd).toContain("Set-Location -LiteralPath 'D:\\Work'");
    expect(cmd).toContain("finally { Remove-Item -LiteralPath 'C:\\tmp\\s.json'");
  });

  test("runLaunch 纯本地模式下不启 daemon、不阻塞更新检查、显示本地模式", async () => {
    const root = join(base, "launch-local");
    const proj = join(root, "proj");
    mkdirSync(proj, { recursive: true });
    const f = makeProduct(root, {
      iniLines: ["[work_dirs]", `1 = ${proj}`, "[state]", `last_work_dir = ${proj}`],
      config: { hubUrl: "", deviceToken: "" },
    });
    let ensureCalls = 0;
    let healthCalls = 0;
    let out = "";
    const io: LaunchIO = {
      write: (s) => { out += s; },
      keys: keyReaderFromList(["0"]),
      readLine: async () => null,
      columns: () => 200,
    };
    const code = await runLaunch({
      home: f.home,
      io,
      isFirstRun: true,
      ensureDaemonFn: async () => { ensureCalls++; return true; },
      healthFn: async () => { healthCalls++; return { hub: "connected" }; },
      checkClaude: () => null,
      autostart: { status: () => ({ enabled: false }), on: () => {}, off: () => {} },
      sleep: async () => {},
    });
    expect(code).toBe(0);
    expect(ensureCalls).toBe(0);
    expect(healthCalls).toBe(0);
    expect(phoneStatusText({ ...DEFAULT_CONFIG, hubUrl: "", deviceToken: "" }, null, false)).toContain("本地模式");
    expect(out).toContain("本地模式（按 h/m 开启远程）");
  });

  test("runMenu 纯本地模式下不启 daemon、不弹首次二维码", async () => {
    const home = join(base, "menu-local");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify({ hubUrl: "", deviceToken: "", workDirs: [] }), "utf8");
    let ensureCalls = 0;
    let qrCalls = 0;
    const printed: string[] = [];
    const io: MenuIO = {
      print: (l) => printed.push(l),
      readLine: async () => "x",
    };
    const code = await runMenu({
      home,
      io,
      ensureDaemonFn: async () => { ensureCalls++; return true; },
      qrTextFn: async () => { qrCalls++; return "QR"; },
    });
    expect(code).toBe(0);
    expect(ensureCalls).toBe(0);
    expect(qrCalls).toBe(0);
    expect(printed.join("\n")).toContain("本地模式（按 h/m 开启远程）");
  });
});
