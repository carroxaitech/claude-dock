/**
 * Playwright globalSetup 启动的 E2E 栈：Hub + 守护进程（test-inline + fake-claude）+ 控制口。
 * 写入 ROOT/tmp/e2e/{url,control,meta}.txt|json，进程保持存活直到被 teardown 杀掉。
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHub, type HubHandle } from "../../packages/hub/src/hub";
import { startDaemon, type DaemonHandle } from "../../packages/agent/src/daemon/daemon";
import { buildAccessUrl, loadConfig, saveConfig } from "../../packages/agent/src/config";
import { ensureLocal, loadIdentity } from "../../packages/agent/src/identity";

const SRC = resolve(import.meta.dir, "..", "..");
const ROOT = resolve(SRC, "..");
const E2E = join(ROOT, "tmp", "e2e");
const DEVICE_TOKEN = "e2e-device-token-1234567890abcd";

function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, "utf8");
  try { rmSync(file, { force: true }); } catch { /* ignore */ }
  renameSync(tmp, file);
}

async function main(): Promise<void> {
  mkdirSync(E2E, { recursive: true });
  const home = join(E2E, "home");
  const workDir = join(E2E, "ws");
  const fakeProjects = join(E2E, "fake-projects");
  const hubData = join(E2E, "hub-data");
  const webRoot = join(SRC, "packages", "web", "dist");
  if (!existsSync(join(webRoot, "index.html"))) {
    console.error("web dist missing; run: bun run build:web");
    process.exit(1);
  }
  mkdirSync(home, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(fakeProjects, { recursive: true });
  mkdirSync(hubData, { recursive: true });

  // 清理上次残留
  for (const f of ["url.txt", "control.txt", "meta.json", "stack.pid"]) {
    try { rmSync(join(E2E, f), { force: true }); } catch { /* ignore */ }
  }

  process.env.CLAUDEDOCK_HOME = home;
  // E2E_CLAUDE_CMD（JSON 数组）：诊断时换成真实 Claude（P18-S11）；默认用 fake-claude
  process.env.CLAUDEDOCK_CLAUDE_CMD = process.env.E2E_CLAUDE_CMD || JSON.stringify([process.execPath, join(SRC, "tools", "fake-claude", "fake-claude.ts")]);
  process.env.FAKE_CLAUDE_PROJECTS = fakeProjects;

  let hub: HubHandle = createHub({
    port: 0, host: "127.0.0.1", dataDir: hubData, webRoot, deviceToken: DEVICE_TOKEN,
  });

  saveConfig(home, {
    hubUrl: `ws://127.0.0.1:${hub.port}/agent`,
    deviceToken: DEVICE_TOKEN,
    deviceName: "e2e-pc",
    workDirs: [workDir],
    allowAnyDir: false,
    claudePath: "",
    claudeArgs: [],
    env: {},
    launcher: process.env.E2E_LAUNCHER || "test-inline", // P18-S11：诊断时可设为 wt（配合 CLAUDEDOCK_WT_WINDOW=new 新开窗口）
    e2e: true,
    notify: { decision: true, done: true, error: true, doneMinSeconds: 30 },
    pcTypingGuardSeconds: 5,
    narrowIdleSeconds: 0, // E9：打开终端立即进入窄屏
  });

  // 身份交给 startDaemon 内的 ensureIdentity（真机指纹），之后再读盘写 url
  const daemon = await startDaemon({ home });
  if (daemon.alreadyRunning) {
    hub.stop();
    console.error("daemon already running in e2e home");
    process.exit(1);
  }
  let d = daemon as Extract<DaemonHandle, { alreadyRunning: false }>;

  // 等 Hub 连接
  const t0 = Date.now();
  while (d.hubLink.state !== "connected") {
    if (Date.now() - t0 > 15000) {
      d.stop(); hub.stop();
      console.error("daemon hub connect timeout");
      process.exit(1);
    }
    await Bun.sleep(50);
  }

  const identity = loadIdentity(home);
  if (!identity) {
    d.stop(); hub.stop();
    console.error("identity missing after daemon start");
    process.exit(1);
  }
  const accessUrl = buildAccessUrl(`ws://127.0.0.1:${hub.port}/agent`, identity.accessToken, identity.e2eKey, true);
  writeAtomic(join(E2E, "url.txt"), accessUrl);

  const local = ensureLocal(home);
  writeAtomic(join(E2E, "meta.json"), JSON.stringify({
    home, workDir, fakeProjects, hubPort: hub.port, hubUrl: hub.url,
    localPort: local.port, localSecret: local.secret,
    deviceId: identity.deviceId, accessToken: identity.accessToken, e2eKey: identity.e2eKey,
    deviceToken: DEVICE_TOKEN, webRoot, hubData,
  }, null, 2));

  // 控制口：restart-hub / pty-write / health
  const control = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true, hubPort: hub.port });
      }
      if (req.method === "POST" && url.pathname === "/restart-hub") {
        const oldPort = hub.port;
        try { hub.stop(); } catch { /* ignore */ }
        await Bun.sleep(200);
        hub = createHub({
          port: oldPort, host: "127.0.0.1", dataDir: hubData, webRoot, deviceToken: DEVICE_TOKEN,
        });
        // 守护进程会自动重连；刷新 url（端口不变）与 meta
        const id = loadIdentity(home)!;
        const u = buildAccessUrl(`ws://127.0.0.1:${hub.port}/agent`, id.accessToken, id.e2eKey, true);
        writeAtomic(join(E2E, "url.txt"), u);
        const loc = ensureLocal(home);
        writeAtomic(join(E2E, "meta.json"), JSON.stringify({
          home, workDir, fakeProjects, hubPort: hub.port, hubUrl: hub.url,
          localPort: loc.port, localSecret: loc.secret,
          deviceId: id.deviceId, accessToken: id.accessToken, e2eKey: id.e2eKey,
          deviceToken: DEVICE_TOKEN, webRoot, hubData,
        }, null, 2));
        return Response.json({ ok: true, port: hub.port });
      }
      // P17-S6：E14 查询会话的 claude pid
      if (req.method === "GET" && url.pathname === "/session-info") {
        const sid = url.searchParams.get("sessionId") ?? "";
        return Response.json({ ok: true, claudePid: d.registry.getClaudePid(sid) ?? null, hostPid: d.registry.getHostPid(sid) ?? null });
      }
      // P17-S6：E19 停止 / 重新启动守护进程（模拟电脑离线）
      if (req.method === "POST" && url.pathname === "/stop-daemon") {
        try { d.stop(); } catch { /* ignore */ }
        return Response.json({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/start-daemon") {
        const next = await startDaemon({ home });
        if (next.alreadyRunning) return Response.json({ ok: false, error: "already running" }, { status: 409 });
        d = next as Extract<DaemonHandle, { alreadyRunning: false }>;
        const t1 = Date.now();
        while (d.hubLink.state !== "connected" && Date.now() - t1 < 15000) await Bun.sleep(50);
        return Response.json({ ok: d.hubLink.state === "connected" });
      }
      // P17-S8：E21 修改常用目录（守护进程热加载配置后向手机广播新快照）
      if (req.method === "POST" && url.pathname === "/set-workdirs") {
        const body = await req.json().catch(() => null) as { workDirs?: string[] } | null;
        if (!body || !Array.isArray(body.workDirs)) return Response.json({ ok: false }, { status: 400 });
        const cfg = loadConfig(home);
        cfg.workDirs = body.workDirs;
        saveConfig(home, cfg);
        return Response.json({ ok: true, workDir });
      }
      // P17-S6：E20 为之后拉起的会话设置 fake 环境变量（只允许 FAKE_ 开头）
      if (req.method === "POST" && url.pathname === "/set-env") {
        const body = await req.json().catch(() => null) as { key?: string; value?: string | null } | null;
        if (!body?.key || !body.key.startsWith("FAKE_")) return Response.json({ ok: false }, { status: 400 });
        if (body.value === null || body.value === undefined) delete process.env[body.key]; else process.env[body.key] = String(body.value);
        return Response.json({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/pty-write") {
        const body = await req.json().catch(() => null) as { sessionId?: string; data?: string } | null;
        if (!body?.sessionId || typeof body.data !== "string") return Response.json({ ok: false }, { status: 400 });
        const loc = ensureLocal(home);
        const r = await fetch(`http://127.0.0.1:${loc.port}/local/test/pty-write`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-cd-secret": loc.secret },
          body: JSON.stringify({ sessionId: body.sessionId, data: body.data }),
        });
        const j = await r.json().catch(() => ({}));
        return Response.json(j, { status: r.status });
      }
      return new Response("not found", { status: 404 });
    },
  });
  writeAtomic(join(E2E, "control.txt"), String(control.port));
  writeAtomic(join(E2E, "stack.pid"), String(process.pid));
  console.log(`e2e stack ready hub=${hub.port} control=${control.port}`);
  console.log(`url=${accessUrl}`);

  const shutdown = () => {
    try { control.stop(true); } catch { /* ignore */ }
    try { d.stop(); } catch { /* ignore */ }
    try { hub.stop(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // 保持存活
  await new Promise(() => undefined);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
