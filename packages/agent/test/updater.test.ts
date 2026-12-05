import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zipSync } from "fflate";
import { ensureConfigFromExample, isHubConfigured, loadConfig } from "../src/config";
import { runHubSetup } from "../src/menu/update-hub-ui";
import { loadProduct } from "../src/product";
import { ensureProfileFromExample } from "../src/profile";
import {
  applyCoreUpdate, applyMirror, applyProductUpdate, checkForUpdates,
  compareVersions, isProtectedUserPath, latestManifestUrl, parseWindowsProxyServer,
} from "../src/updater";
import { cleanupDir, tmpDir } from "./util";

const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function setupProductDir(): { root: string; home: string } {
  const root = tmpDir("upd-prod");
  dirs.push(root);
  const home = join(root, "data");
  mkdirSync(join(root, "core", "terminal"), { recursive: true });
  mkdirSync(join(root, "profiles"), { recursive: true });
  mkdirSync(join(root, "templates"), { recursive: true });
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(join(root, "product.json"), JSON.stringify({
    schema: 1,
    id: "yy-agent",
    name: "yy-claude",
    version: "1.3.0",
    exeName: "yy-agent.exe",
    windowTitle: "yy-claude",
    hubUrl: "wss://dock.example.com/agent",
    profile: { dir: "profiles", template: "templates/claudecode.tpl.json", defaultModel: "yy-claude", clearProxyEnv: true, keyLabel: "API Key" },
    workDirs: { ini: "launcher.config.ini", defaultEntryLabel: "Agent 默认" },
    update: { coreRepo: "carroxaitech/claude-dock", productRepo: "carroxaitech/yy-claude" },
    launcher: { closeAfterOpen: true },
  }, null, 2), "utf8");
  writeFileSync(join(root, "core", "yy-agent.exe"), "OLD-EXE-BINARY", "utf8");
  writeFileSync(join(root, "core", "conpty.dll"), "OLD-CONPTY", "utf8");
  writeFileSync(join(root, "core", "terminal", "wt.exe"), "PORTABLE-WT-KEEP", "utf8");
  writeFileSync(join(root, "profiles", "yy-claude.cfg"), "url = https://my-api.test\nkey = sk-my-real-secret-key\nmodel = yy-claude\n", "utf8");
  writeFileSync(join(root, "launcher.config.ini"), "[WorkDirs]\nD:\\MyProj\n", "utf8");
  writeFileSync(join(home, "config.json"), JSON.stringify({ hubUrl: "wss://my-hub.test/agent", deviceToken: "tok-real-1234567890abcdef" }), "utf8");
  writeFileSync(join(home, "state", "identity.json"), "{\"keep\":true}", "utf8");
  writeFileSync(join(root, "templates", "claudecode.tpl.json"), "{\"model\":\"old\"}", "utf8");
  return { root, home };
}

test("版本号比较、镜像拼接与受保护路径过滤", () => {
  expect(compareVersions("1.3.1", "1.3.0")).toBe(1);
  expect(compareVersions("v1.3.0", "1.3.0")).toBe(0);
  expect(compareVersions("1.2.9", "1.3.0")).toBe(-1);
  expect(applyMirror("https://github.com/a/b", "https://ghfast.top")).toBe("https://ghfast.top/https://github.com/a/b");
  expect(latestManifestUrl("carroxaitech/claude-dock")).toBe("https://github.com/carroxaitech/claude-dock/releases/latest/download/latest.json");

  // 用户实际配置文件必须受保护
  expect(isProtectedUserPath("profiles/yy-claude.cfg")).toBe(true);
  expect(isProtectedUserPath("data/config.json")).toBe(true);
  expect(isProtectedUserPath("data/state/identity.json")).toBe(true);
  expect(isProtectedUserPath("launcher.config.ini")).toBe(true);
  expect(isProtectedUserPath("core/yy-agent.exe")).toBe(true);
  expect(isProtectedUserPath("core/terminal/wt.exe")).toBe(true);
  expect(isProtectedUserPath("../escape.txt")).toBe(true);

  // 模板、产品配置、文档允许更新
  expect(isProtectedUserPath("profiles/yy-claude.cfg.example")).toBe(false);
  expect(isProtectedUserPath("data/config.json.example")).toBe(false);
  expect(isProtectedUserPath("templates/claudecode.tpl.json")).toBe(false);
  expect(isProtectedUserPath("product.json")).toBe(false);
  expect(isProtectedUserPath("README.md")).toBe(false);
  expect(parseWindowsProxyServer("127.0.0.1:10808")).toBe("http://127.0.0.1:10808");
  expect(parseWindowsProxyServer("http=127.0.0.1:7890;https=127.0.0.1:7891")).toBe("http://127.0.0.1:7891");
  expect(parseWindowsProxyServer("socks5://127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
  expect(parseWindowsProxyServer("")).toBeUndefined();
});

test(".example 首次运行自动初始化且绝不覆盖已有配置", () => {
  const root = tmpDir("upd-example");
  dirs.push(root);
  const home = join(root, "data");
  mkdirSync(join(root, "profiles"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(root, "product.json"), JSON.stringify({
    schema: 1, id: "yy-agent", name: "yy", exeName: "yy-agent.exe", windowTitle: "yy", hubUrl: "wss://dock.example.com/agent",
    profile: { dir: "profiles", template: "templates/claudecode.tpl.json", defaultModel: "yy-claude", clearProxyEnv: true, keyLabel: "API Key" },
  }), "utf8");
  writeFileSync(join(root, "profiles", "yy-claude.cfg.example"), "url = https://api.example.com\nkey =\nmodel = yy-claude\n", "utf8");
  writeFileSync(join(home, "config.json.example"), JSON.stringify({ hubUrl: "wss://dock.example.com/agent", deviceToken: "" }), "utf8");

  const lp = loadProduct(home);
  expect(ensureProfileFromExample(lp)).toBe(join(root, "profiles", "yy-claude.cfg"));
  expect(ensureConfigFromExample(home)).toBe(true);
  expect(existsSync(join(root, "profiles", "yy-claude.cfg"))).toBe(true);
  expect(existsSync(join(home, "config.json"))).toBe(true);
  expect(isHubConfigured(loadConfig(home))).toBe(false);

  // 修改用户配置后再次调用不得覆盖
  writeFileSync(join(root, "profiles", "yy-claude.cfg"), "url = https://real\nkey = sk-123\n", "utf8");
  expect(ensureProfileFromExample(lp)).toBeNull();
  expect(ensureConfigFromExample(home)).toBe(false);
  expect(readFileSync(join(root, "profiles", "yy-claude.cfg"), "utf8")).toContain("sk-123");
});

test("双轨自更新：独立检查核心与产品、SHA-256 校验拦截、热替换核心与产品配置且 100% 保留用户文件", async () => {
  const { root, home } = setupProductDir();
  const te = new TextEncoder();

  const newCoreZip = zipSync({
    "claudedock.exe": te.encode("NEW-CORE-1.3.1"),
    "conpty.dll": te.encode("NEW-CONPTY-1.3.1"),
    "OpenConsole.exe": te.encode("NEW-OC-1.3.1"),
    "THIRD_PARTY_NOTICES.txt": te.encode("NOTICES"),
  });
  const newProdZip = zipSync({
    "product.json": te.encode(JSON.stringify({
      schema: 1, id: "yy-agent", name: "yy-claude", version: "1.3.2", exeName: "yy-agent.exe", windowTitle: "yy-claude",
      hubUrl: "wss://dock.example.com/agent",
      update: { coreRepo: "carroxaitech/claude-dock", productRepo: "carroxaitech/yy-claude" },
    })),
    "templates/claudecode.tpl.json": te.encode("{\"model\":\"new-1.3.2\"}"),
    "profiles/yy-claude.cfg.example": te.encode("url = https://api.example.com\nkey =\n"),
    // 故意塞入受保护路径，验证更新器绝对不会覆盖用户配置
    "profiles/yy-claude.cfg": te.encode("SHOULD-NOT-OVERWRITE"),
    "data/config.json": te.encode("{\"deviceToken\":\"SHOULD-NOT-OVERWRITE\"}"),
    "launcher.config.ini": te.encode("SHOULD-NOT-OVERWRITE"),
  });

  const coreManifest = {
    schema: 1, kind: "core", version: "9.1.0",
    assets: { core: { name: "claudedock-core-v9.1.0-win-x64.zip", url: "https://dl.test/core.zip", size: newCoreZip.byteLength, sha256: sha(newCoreZip) } },
  };
  const prodManifest = {
    schema: 1, kind: "product", version: "1.3.2",
    assets: { config: { name: "yy-claude-config-v1.3.2.zip", url: "https://dl.test/prod.zip", size: newProdZip.byteLength, sha256: sha(newProdZip) } },
  };

  const mockFetch = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("claude-dock/releases/latest/download/latest.json")) return Response.json(coreManifest);
    if (u.includes("yy-claude/releases/latest/download/latest.json")) return Response.json(prodManifest);
    if (u === "https://dl.test/core.zip") return new Response(newCoreZip);
    if (u === "https://dl.test/prod.zip") return new Response(newProdZip);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const check = await checkForUpdates(home, { fetchFn: mockFetch });
  expect(check.core.hasUpdate).toBe(true);
  expect(check.core.latest).toBe("9.1.0");
  expect(check.product?.hasUpdate).toBe(true);
  expect(check.product?.latest).toBe("1.3.2");

  // 错误哈希必须拒绝，不改磁盘
  await expect(applyCoreUpdate(home, "9.1.0", { ...coreManifest.assets.core, sha256: "0".repeat(64) }, { fetchFn: mockFetch })).rejects.toThrow("SHA-256");
  expect(readFileSync(join(root, "core", "yy-agent.exe"), "utf8")).toBe("OLD-EXE-BINARY");

  // 正常核心更新
  let stopped = 0; let started = 0;
  const coreRes = await applyCoreUpdate(home, "9.1.0", coreManifest.assets.core, {
    fetchFn: mockFetch,
    stopDaemonFn: async () => { stopped++; },
    startDaemonFn: async () => { started++; },
  });
  expect(stopped).toBe(1);
  expect(started).toBe(1);
  expect(readFileSync(join(root, "core", "yy-agent.exe"), "utf8")).toBe("NEW-CORE-1.3.1");
  expect(readFileSync(join(coreRes.backupDir, "yy-agent.exe"), "utf8")).toBe("OLD-EXE-BINARY");
  expect(readFileSync(join(root, "core", "CORE_VERSION.txt"), "utf8")).toContain("core 9.1.0");
  expect(readFileSync(join(root, "core", "terminal", "wt.exe"), "utf8")).toBe("PORTABLE-WT-KEEP");

  // 正常产品配置更新
  const prodRes = await applyProductUpdate(home, "1.3.2", prodManifest.assets.config, { fetchFn: mockFetch });
  expect(prodRes.updatedFiles).toContain("templates/claudecode.tpl.json");
  expect(prodRes.skippedProtected).toContain("profiles/yy-claude.cfg");
  expect(prodRes.skippedProtected).toContain("data/config.json");
  expect(prodRes.skippedProtected).toContain("launcher.config.ini");
  // 验证全部用户数据丝毫无损
  expect(readFileSync(join(root, "templates", "claudecode.tpl.json"), "utf8")).toContain("new-1.3.2");
  expect(readFileSync(join(root, "profiles", "yy-claude.cfg"), "utf8")).toContain("sk-my-real-secret-key");
  expect(readFileSync(join(home, "config.json"), "utf8")).toContain("tok-real-1234567890abcdef");
  expect(readFileSync(join(home, "state", "identity.json"), "utf8")).toContain("keep");
  expect(readFileSync(join(root, "launcher.config.ini"), "utf8")).toContain("MyProj");
});

test("[h] 远程服务配置：在产品模式下保存真实 hubUrl 与 deviceToken 并生效", async () => {
  const { home } = setupProductDir();
  writeFileSync(join(home, "config.json"), JSON.stringify({ hubUrl: "wss://dock.example.com/agent", deviceToken: "" }), "utf8");
  expect(isHubConfigured(loadConfig(home))).toBe(false);

  const answers = ["1", "wss://real-hub.myorg.net/agent", "real-device-token-0123456789"];
  const printed: string[] = [];
  await runHubSetup(home, {
    print: (l) => printed.push(l),
    readLine: async () => answers.shift() ?? "",
  });
  const cfg = loadConfig(home);
  expect(cfg.hubUrl).toBe("wss://real-hub.myorg.net/agent");
  expect(cfg.deviceToken).toBe("real-device-token-0123456789");
  expect(isHubConfigured(cfg)).toBe(true);
});

test("已配 Hub 时优先经 Hub /updates/ 携带 Bearer 令牌拉取，Hub 不可用时自动回退 GitHub", async () => {
  const { home } = setupProductDir();
  const te = new TextEncoder();
  const coreZip = zipSync({ "claudedock.exe": te.encode("NEW-VIA-HUB") });
  const coreManifest = {
    schema: 1,
    kind: "core",
    version: "9.5.0",
    assets: {
      core: {
        name: "claudedock-core-v9.5.0-win-x64.zip",
        url: "https://github.com/carroxaitech/claude-dock/releases/download/v9.5.0/claudedock-core-v9.5.0-win-x64.zip",
        size: coreZip.byteLength,
        sha256: sha(coreZip),
      },
    },
  };
  const prodManifest = { schema: 1, kind: "product", version: "1.3.0", assets: {} };
  const calls: Array<{ url: string; auth?: string }> = [];

  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: u, auth: hdrs.authorization });
    // core 经 Hub 中转成功
    if (u === "https://my-hub.test/updates/carroxaitech/claude-dock/latest.json" && hdrs.authorization === "Bearer tok-real-1234567890abcdef") {
      return Response.json(coreManifest);
    }
    if (u === "https://my-hub.test/updates/carroxaitech/claude-dock/download/v9.5.0/claudedock-core-v9.5.0-win-x64.zip" && hdrs.authorization === "Bearer tok-real-1234567890abcdef") {
      return new Response(coreZip);
    }
    // product 模拟旧 Hub 返回 404 → 自动回退直连 GitHub
    if (u === "https://my-hub.test/updates/carroxaitech/yy-claude/latest.json") {
      return new Response("not found", { status: 404 });
    }
    if (u === "https://github.com/carroxaitech/yy-claude/releases/latest/download/latest.json") {
      return Response.json(prodManifest);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const check = await checkForUpdates(home, { fetchFn: mockFetch });
  expect(check.core.hasUpdate).toBe(true);
  expect(check.core.via).toBe("hub");
  expect(check.product?.via).toBe("github");
  expect(calls.some((c) => c.url.startsWith("https://my-hub.test/updates/carroxaitech/claude-dock/latest.json") && c.auth === "Bearer tok-real-1234567890abcdef")).toBe(true);

  const res = await applyCoreUpdate(home, "9.5.0", check.core.asset!, {
    fetchFn: mockFetch,
    stopDaemonFn: async () => undefined,
    startDaemonFn: async () => undefined,
  });
  expect(res.updatedFiles).toContain("yy-agent.exe");
  expect(calls.some((c) => c.url.includes("/updates/carroxaitech/claude-dock/download/v9.5.0/"))).toBe(true);
});
