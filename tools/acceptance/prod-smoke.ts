/**
 * 生产 Hub 冒烟：打包 exe daemon + 公网 Hub + 真实 Claude（短链路）
 * bun tools/acceptance/prod-smoke.ts
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { APP_VERSION } from "../../packages/agent/src/main-shared";
import { isPidAlive } from "../../packages/agent/src/daemon/watchdog";
import { connectPhone } from "./phone-client";

const SRC = resolve(import.meta.dir, "..", "..");
const ROOT = resolve(SRC, "..");
const ENV_FILE = process.env.CLAUDEDOCK_DEPLOY_ENV || join(ROOT, "tmp", "deploy-hub.env");
const EXE = join(ROOT, "tmp", "package", `claudedock-${APP_VERSION}-win-x64`, "claudedock.exe"); // P18-S16：解包目录移到 tmp/package
const OUT = join(ROOT, "tmp", "prod-smoke", `run-${Date.now()}`);
const HOME = join(OUT, "home");
const WS = join(OUT, "ws");

function loadEnvField(key: string): string {
  const text = readFileSync(ENV_FILE, "utf8");
  const m = text.match(new RegExp(`^${key}=(.+)$`, "m"));
  return m?.[1]?.trim() ?? "";
}
function loadHubBase(): string {
  return (process.env.PUBLIC_URL || loadEnvField("PUBLIC_URL") || "https://dock.example.com").replace(/\/+$/, "");
}
function loadToken(): string {
  const tok = loadEnvField("DEVICE_TOKEN");
  if (!tok) throw new Error("no DEVICE_TOKEN in deploy-hub.env");
  return tok;
}

async function waitFor<T>(pred: () => T | null | false | Promise<T | null | false>, ms: number, label: string): Promise<T> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await pred();
    if (v) return v as T;
    await Bun.sleep(200);
  }
  throw new Error(`timeout ${label}`);
}

async function main(): Promise<void> {
  if (!existsSync(EXE)) throw new Error(`missing ${EXE}`);
  if (!existsSync(ENV_FILE)) throw new Error(`missing ${ENV_FILE}`);
  const HUB = loadHubBase();
  const hubWs = `${HUB.replace(/^http/i, "ws")}/agent`;
  const token = loadToken();
  mkdirSync(HOME, { recursive: true });
  mkdirSync(WS, { recursive: true });
  writeFileSync(join(HOME, "config.json"), JSON.stringify({
    hubUrl: hubWs,
    deviceToken: token,
    deviceName: "prod-smoke-pc",
    workDirs: [WS],
    allowAnyDir: false,
    claudePath: "",
    claudeArgs: [],
    env: {},
    launcher: "auto",
    e2e: true,
    notify: { decision: true, done: true, error: true, doneMinSeconds: 30 },
    pcTypingGuardSeconds: 5,
    narrowIdleSeconds: 10,
  }, null, 2), "utf8");
  copyFileSync(EXE, join(HOME, "claudedock.exe"));

  const hz = await fetch(`${HUB}/healthz`);
  if (!hz.ok) throw new Error(`healthz ${hz.status}`);
  console.log("PASS healthz", await hz.json());

  const daemon = Bun.spawn({
    cmd: [join(HOME, "claudedock.exe"), "daemon"],
    cwd: HOME,
    env: { ...process.env, CLAUDEDOCK_HOME: HOME, CLAUDEDOCK_ACCEPTANCE: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    const local = await waitFor(() => {
      try {
        return JSON.parse(readFileSync(join(HOME, "state", "local.json"), "utf8")) as { port: number; secret: string };
      } catch { return null; }
    }, 20000, "local.json");

    await waitFor(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${local.port}/local/health`, { headers: { "x-cd-secret": local.secret } });
        if (!r.ok) return null;
        const j = await r.json() as { hub?: string };
        return j.hub === "connected" ? true : null;
      } catch { return null; }
    }, 45000, "hub connected");
    console.log("PASS daemon hub=connected");

    const id = JSON.parse(readFileSync(join(HOME, "state", "identity.json"), "utf8")) as {
      deviceId: string; accessToken: string; e2eKey: string;
    };
    const phone = await connectPhone({
      webBase: HUB,
      accessToken: id.accessToken,
      e2eKey: id.e2eKey,
      deviceId: id.deviceId,
    });
    console.log("PASS phone authed", phone.browserId);

    const ack = await phone.request({ type: "session.open", v: 1, reqId: "p1", cwd: WS, continueLast: false }, 60000);
    if (ack.type !== "ack" || !ack.ok) throw new Error(JSON.stringify(ack));
    const sid = String((ack as { sessionId?: string }).sessionId ?? "");
    await waitFor(() => {
      for (let i = phone.messages.length - 1; i >= 0; i--) {
        const m = phone.messages[i]!;
        if (m.type === "state" && m.sessionId === sid && m.state.phase === "idle") return true;
        if (m.type === "session.upsert" && m.session.sessionId === sid && m.session.state.phase === "idle") return true;
      }
      return null;
    }, 180000, "idle");
    console.log("PASS session.open idle", sid);

    const info = await fetch(`http://127.0.0.1:${local.port}/local/test/session?sessionId=${encodeURIComponent(sid)}`, {
      headers: { "x-cd-secret": local.secret },
    }).then((r) => r.json()) as { claudePid?: number };
    const claudePid = info.claudePid;
    if (!claudePid) throw new Error("no claudePid");
    console.log("PASS claudePid", claudePid);

    await phone.request({
      type: "input.text", v: 1, reqId: "p2", sessionId: sid, force: true,
      text: "Use the Bash tool to run exactly: echo cd-prod-ok",
    }, 30000);
    await waitFor(() => JSON.stringify(phone.messages).includes("cd-prod-ok") ? true : null, 180000, "echo");
    const hadDecision = phone.messages.some((m) => m.type === "decision.open");
    if (hadDecision) throw new Error("unexpected decision card on bash");
    console.log("PASS bash echo cd-prod-ok (no decision)");

    await phone.request({ type: "session.close", v: 1, reqId: "p3", sessionId: sid }, 60000);
    const t0 = Date.now();
    let gone = false;
    while (Date.now() - t0 < 5000) {
      if (!isPidAlive(claudePid)) { gone = true; break; }
      await Bun.sleep(200);
    }
    if (!gone) throw new Error("claude still alive");
    console.log("PASS session.close claude exited");
    phone.close();
    console.log("\n生产冒烟全部通过");
  } finally {
    try { daemon.kill(); } catch { /* */ }
    await Bun.sleep(500);
    try { rmSync(OUT, { recursive: true, force: true }); } catch { /* */ }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
