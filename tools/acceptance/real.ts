/**
 * P15-S2 真机验收：真实 Claude + 打包 exe + 真实窗口
 * bun tools/acceptance/real.ts
 */
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { APP_VERSION } from "../../packages/agent/src/main-shared";
import { isPidAlive } from "../../packages/agent/src/daemon/watchdog";
import { connectPhone, type PhoneClient } from "./phone-client";
import { diffIntrusion, pluginsContainBridge, snapshotIntrusion } from "./intrusion";
import type { AgentMsg } from "../../packages/shared/src/index";

const SRC = resolve(import.meta.dir, "..", "..");
const ROOT = resolve(SRC, "..");
const ACCEPT_ROOT = join(ROOT, "tmp", "acceptance");
const OUT = join(ACCEPT_ROOT, `run-${Date.now()}`);
const HOME = join(OUT, "home");
const WS = join(OUT, "ws");
const REPORT = join(ACCEPT_ROOT, "report.json");
const EXE = join(ROOT, "tmp", "package", `claudedock-${APP_VERSION}-win-x64`, "claudedock.exe"); // P18-S16：解包目录移到 tmp/package
const ASK = 'Use the AskUserQuestion tool to ask me one question "Pick a color" with options "Red" and "Blue". After I answer, reply with exactly: cd-ask-<answer>';
const DEVICE_TOKEN = `accept-${randomBytes(16).toString("hex")}`;

type Item = { id: string; ok: boolean; detail: string; skipped?: boolean };
const items: Item[] = [];
let realCalls = 0;

function record(id: string, ok: boolean, detail: string, skipped = false): void {
  items.push({ id, ok, detail, ...(skipped ? { skipped: true } : {}) });
  console.log(`${skipped ? "SKIP" : ok ? "PASS" : "FAIL"}  ${id} — ${detail}`);
}

function loadPickFirstKeys(): string {
  const p = join(ROOT, "tmp", "probes", "p-dialog", "result.json");
  if (!existsSync(p)) return "\r";
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as { pickFirstKeys?: string };
    return typeof j.pickFirstKeys === "string" ? j.pickFirstKeys : "\r";
  } catch { return "\r"; }
}

function localState(): { port: number; secret: string } {
  return JSON.parse(readFileSync(join(HOME, "state", "local.json"), "utf8")) as { port: number; secret: string };
}

function identity(): { deviceId: string; accessToken: string; e2eKey: string } {
  return JSON.parse(readFileSync(join(HOME, "state", "identity.json"), "utf8")) as {
    deviceId: string; accessToken: string; e2eKey: string;
  };
}

async function waitFor<T>(pred: () => T | null | undefined | false | Promise<T | null | undefined | false>, timeoutMs: number, label: string): Promise<T> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await pred();
    if (v) return v as T;
    await Bun.sleep(200);
  }
  throw new Error(`timeout ${label}`);
}

function phaseOf(phone: PhoneClient, sid: string): string {
  for (let i = phone.messages.length - 1; i >= 0; i--) {
    const m = phone.messages[i]!;
    if (m.type === "state" && m.sessionId === sid) return m.state.phase;
    if (m.type === "session.upsert" && m.session.sessionId === sid) return m.session.state.phase;
  }
  return "";
}

function blocksOf(phone: PhoneClient, sid: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const m of phone.messages) {
    if (m.type === "blocks" && m.sessionId === sid) {
      for (const b of m.blocks) out.push(b as unknown as Record<string, unknown>);
    }
  }
  return out;
}

function textBlob(phone: PhoneClient, sid: string): string {
  return JSON.stringify(blocksOf(phone, sid));
}

type FrameMsg = Extract<AgentMsg, { type: "terminal.frame" }>;
/** 合并后的当前终端画面：全量帧（baseFrameId=0）重置，增量帧只含变化的行，按行覆盖（P17-S6：之前只看最后一帧会漏掉未变化的行） */
function frameText(phone: PhoneClient, sid: string): string {
  let rows = new Map<number, FrameMsg["lines"][number]["cells"]>();
  let shape = "";
  let count = 0;
  for (const m of phone.messages) {
    if (m.type !== "terminal.frame" || m.sessionId !== sid) continue;
    const s = `${m.epoch}:${m.cols}x${m.rows}`;
    if (m.baseFrameId === 0 || s !== shape) { rows = new Map(); shape = s; }
    for (const line of m.lines) rows.set(line.row, line.cells);
    count = m.rows;
  }
  const out: string[] = [];
  for (let r = 0; r < count; r++) {
    out.push((rows.get(r) ?? []).map((c) => {
      const t = c[0] ?? "";
      const w = Math.max(1, Number(c[4] ?? 1));
      return t.length ? t : " ".repeat(w);
    }).join(""));
  }
  return out.join("\n");
}

async function waitIdle(phone: PhoneClient, sid: string, timeoutMs = 180000): Promise<void> {
  await waitFor(() => phaseOf(phone, sid) === "idle" ? true : null, timeoutMs, "idle");
}

/** 发送后等结果：不能只等 idle（当前可能已是 idle，会立刻返回） */
async function waitUntilTrue(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  await waitFor(() => (check() ? true : null), timeoutMs, label);
}

async function ptyWrite(sessionId: string, data: string): Promise<void> {
  const local = localState();
  const r = await fetch(`http://127.0.0.1:${local.port}/local/test/pty-write`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cd-secret": local.secret },
    body: JSON.stringify({ sessionId, data }),
  });
  if (!r.ok) throw new Error(`pty-write ${r.status}`);
}

async function sessionPids(sessionId: string): Promise<{ hostPid?: number; claudePid?: number }> {
  const local = localState();
  const r = await fetch(`http://127.0.0.1:${local.port}/local/test/session?sessionId=${encodeURIComponent(sessionId)}`, {
    headers: { "x-cd-secret": local.secret },
  });
  if (!r.ok) return {};
  return await r.json() as { hostPid?: number; claudePid?: number };
}

function runDirEmpty(): boolean {
  const run = join(HOME, "state", "run");
  if (!existsSync(run)) return true;
  return readdirSync(run).length === 0;
}

async function pickFreePort(): Promise<number> {
  const srv = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const port = srv.port ?? 0;
  srv.stop(true);
  if (!port) throw new Error("no free port");
  return port;
}

async function main(): Promise<void> {
  if (!existsSync(EXE)) {
    console.error(`缺少打包 exe：${EXE}，请先 bun tools/package/build-agent.ts`);
    process.exit(1);
  }

  mkdirSync(ACCEPT_ROOT, { recursive: true });
  mkdirSync(HOME, { recursive: true });
  mkdirSync(WS, { recursive: true });
  writeFileSync(join(WS, ".mcp.json"), "{}\n", "utf8");
  mkdirSync(join(WS, ".claude"), { recursive: true });
  writeFileSync(join(WS, ".claude", "keep.txt"), "keep\n", "utf8");

  const hubPort = await pickFreePort();
  const hubData = join(OUT, "hub-data");
  mkdirSync(hubData, { recursive: true });
  const hubProc = Bun.spawn({
    cmd: [process.execPath, "run", join(SRC, "packages", "hub", "src", "main.ts")],
    cwd: SRC,
    env: {
      ...process.env,
      DEVICE_TOKEN,
      PORT: String(hubPort),
      HOST: "127.0.0.1",
      DATA_DIR: hubData,
      WEB_ROOT: join(SRC, "packages", "web", "dist"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    await waitFor(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${hubPort}/healthz`);
        return r.ok ? true : null;
      } catch { return null; }
    }, 20000, "hub healthz");

    writeFileSync(join(HOME, "config.json"), JSON.stringify({
      hubUrl: `ws://127.0.0.1:${hubPort}/agent`,
      deviceToken: DEVICE_TOKEN,
      deviceName: "acceptance-pc",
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

    const daemon = Bun.spawn({
      cmd: [join(HOME, "claudedock.exe"), "daemon"],
      cwd: HOME,
      env: {
        ...process.env,
        CLAUDEDOCK_HOME: HOME,
        CLAUDEDOCK_ACCEPTANCE: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      await waitFor(() => {
        try {
          const local = localState();
          return local.port > 0 ? local : null;
        } catch { return null; }
      }, 20000, "daemon local.json");

      await waitFor(async () => {
        try {
          const local = localState();
          const r = await fetch(`http://127.0.0.1:${local.port}/local/health`, { headers: { "x-cd-secret": local.secret } });
          if (!r.ok) return null;
          const j = await r.json() as { hub?: string };
          return j.hub === "connected" ? true : null;
        } catch { return null; }
      }, 30000, "hub connected");

      const id = identity();
      const phone = await connectPhone({
        webBase: `http://127.0.0.1:${hubPort}`,
        accessToken: id.accessToken,
        e2eKey: id.e2eKey,
        deviceId: id.deviceId,
      });

      const before = snapshotIntrusion(WS);
      let sid = "";
      let claudePid: number | undefined;

      // —— A1 ——
      try {
        const ack = await phone.request({ type: "session.open", v: 1, reqId: "a1", cwd: WS, continueLast: false }, 60000);
        if (ack.type !== "ack" || !ack.ok) throw new Error(`open ack fail ${JSON.stringify(ack)}`);
        sid = String((ack as { sessionId?: string }).sessionId ?? "");
        if (!sid) throw new Error("no sessionId");
        await waitIdle(phone, sid, 180000);
        const pids = await sessionPids(sid);
        claudePid = pids.claudePid;
        if (!claudePid) throw new Error(`no claudePid host=${pids.hostPid}`);
        record("A1", true, `session=${sid} claudePid=${claudePid} idle`);
      } catch (e) {
        record("A1", false, String(e).slice(0, 300));
      }

      // —— A2 ——
      try {
        if (!sid) throw new Error("no session");
        const opensBefore = phone.messages.filter((m) => m.type === "decision.open").length;
        const blobBefore = textBlob(phone, sid);
        realCalls++;
        await phone.request({ type: "input.text", v: 1, reqId: "a2-1", sessionId: sid, text: "Use the Bash tool to run exactly: echo cd-accept-1" }, 30000);
        await waitUntilTrue(() => textBlob(phone, sid).includes("cd-accept-1") && textBlob(phone, sid) !== blobBefore, 180000, "a2 echo");
        await waitIdle(phone, sid, 60000);
        const opensMid = phone.messages.filter((m) => m.type === "decision.open").length;
        const noCard = opensMid === opensBefore;
        // P17-S6：user 块必须标注来自手机
        const hasUser = blocksOf(phone, sid).some((b) => b.kind === "user" && b.origin === "phone" && String(b.text ?? "").includes("cd-accept-1"));
        const hasBash = blocksOf(phone, sid).some((b) =>
          b.kind === "tool" && String(b.name ?? "").toLowerCase().includes("bash") && b.status === "ok");
        if (!(noCard && hasUser && hasBash)) {
          throw new Error(`part1 noCard=${noCard} user=${hasUser} bash=${hasBash}`);
        }

        realCalls++;
        const seen = new Set(phone.messages.filter((m) => m.type === "decision.open").map((m) => m.type === "decision.open" ? m.decision.decisionId : ""));
        await phone.request({ type: "input.text", v: 1, reqId: "a2-2", sessionId: sid, text: ASK }, 30000);
        const open = await phone.waitFor((m) => m.type === "decision.open" && m.sessionId === sid && !seen.has(m.decision.decisionId), 120000);
        if (open.type !== "decision.open") throw new Error("no question");
        await phone.request({
          type: "decision.respond", v: 1, reqId: "a2-ans", sessionId: sid, decisionId: open.decision.decisionId,
          answer: { action: "answer", answers: { "Pick a color": ["Blue"] } },
        }, 30000);
        await waitUntilTrue(() => textBlob(phone, sid).includes("cd-ask-Blue"), 180000, "a2 blue");
        await waitIdle(phone, sid, 60000);
        record("A2", true, "bash 无卡 + ask Blue");
      } catch (e) {
        record("A2", false, String(e).slice(0, 400));
      }

      // —— A3 ——
      try {
        if (!sid) throw new Error("no session");
        await Bun.sleep(6000);
        const seen = new Set(phone.messages.filter((m) => m.type === "decision.open").map((m) => m.type === "decision.open" ? m.decision.decisionId : ""));
        realCalls++;
        await phone.request({ type: "input.text", v: 1, reqId: "a3", sessionId: sid, text: ASK }, 30000);
        const open = await phone.waitFor((m) => m.type === "decision.open" && m.sessionId === sid && !seen.has(m.decision.decisionId), 120000);
        if (open.type !== "decision.open") throw new Error("no question");
        const keys = loadPickFirstKeys();
        await Bun.sleep(800);
        const pcAt = Date.now();
        await ptyWrite(sid, keys);
        const closed = await phone.waitFor((m) => m.type === "decision.closed" && m.decisionId === (open.type === "decision.open" ? open.decision.decisionId : ""), 30000);
        const closeMs = Date.now() - pcAt;
        if (closed.type !== "decision.closed" || closed.by !== "pc") throw new Error(`closed by=${closed.type === "decision.closed" ? closed.by : "?"}`);
        // P17-S6：R5 要求另一方的卡片 3 秒内撤销
        if (closeMs > 3000) throw new Error(`card closed after ${closeMs}ms (> 3000ms)`);
        await waitUntilTrue(() => textBlob(phone, sid).includes("cd-ask-Red"), 180000, "a3 red");
        await waitIdle(phone, sid, 60000);
        record("A3", true, `pc first pickFirstKeys=${JSON.stringify(keys)}`);
      } catch (e) {
        record("A3", false, String(e).slice(0, 400));
      }

      // —— A4 ——
      try {
        if (!sid) throw new Error("no session");
        phone.send({ type: "terminal.open", v: 1, sessionId: sid, cols: 60, rows: 30 });
        await phone.waitFor((m) => m.type === "terminal.status" && m.sessionId === sid && m.open === true, 15000);
        await phone.waitFor((m) => m.type === "terminal.frame" && m.sessionId === sid, 20000);
        const framesBefore = phone.messages.filter((m) => m.type === "terminal.frame" && m.sessionId === sid).length;
        // P17-S6：只以模型选择器特有的文字为成功判据（模型名会出现在顶部横幅里，不能作为判据；应用光标模式平时就可能成立）
        const PICKER_RE = /Select model|Switch between Claude models|Choose (a|the) model/i;
        if (PICKER_RE.test(frameText(phone, sid))) throw new Error("picker text present before /model");
        realCalls++;
        const ackModel = await phone.request({ type: "input.text", v: 1, reqId: "a4", sessionId: sid, text: "/model", force: true }, 30000);
        if (ackModel.type !== "ack" || !ackModel.ok) throw new Error(` /model ack ${JSON.stringify(ackModel)}`);
        await waitUntilTrue(() => {
          const frames = phone.messages.filter((m) => m.type === "terminal.frame" && m.sessionId === sid) as FrameMsg[];
          if (frames.length <= framesBefore) return false;
          return PICKER_RE.test(frameText(phone, sid));
        }, 90000, "frame model picker");
        for (let i = 0; i < 4; i++) {
          await phone.request({ type: "input.keys", v: 1, reqId: `a4-esc-${i}`, sessionId: sid, keys: ["esc"] }, 10000);
          await Bun.sleep(400);
        }
        phone.send({ type: "terminal.close", v: 1, sessionId: sid });
        await Bun.sleep(1000);
        await waitIdle(phone, sid, 60000);
        record("A4", true, "terminal /model + Esc");
      } catch (e) {
        const sample = frameText(phone, sid).replace(/\s+/g, " ").slice(0, 200);
        record("A4", false, `${String(e).slice(0, 200)} frame=${sample}`);
        try {
          for (let i = 0; i < 3; i++) {
            await phone.request({ type: "input.keys", v: 1, reqId: `a4-rec-${i}`, sessionId: sid, keys: ["esc"] }, 8000);
          }
          phone.send({ type: "terminal.close", v: 1, sessionId: sid });
        } catch { /* */ }
      }

      // —— A5 ——
      try {
        if (!sid) throw new Error("no session");
        await waitIdle(phone, sid, 60000);
        const adb = Bun.spawnSync(["where.exe", "adb"], { stdout: "pipe", stderr: "pipe" });
        const useAdb = adb.exitCode === 0;
        const expectRe = useAdb ? /List of devices attached|adb\.exe|daemon started|device\s/i : /cmd\.exe/i;
        const opensBefore = phone.messages.filter((m) => m.type === "decision.open").length;
        const blobBefore = textBlob(phone, sid);
        realCalls++;
        const ack5 = await phone.request({
          type: "input.text", v: 1, reqId: "a5", sessionId: sid, force: true,
          text: useAdb
            ? "Use the Bash tool to run exactly: adb devices"
            : "Use the Bash tool to run exactly: where.exe cmd",
        }, 30000);
        if (ack5.type !== "ack" || !ack5.ok) throw new Error(`a5 ack ${JSON.stringify(ack5)}`);
        await waitUntilTrue(() => textBlob(phone, sid) !== blobBefore && expectRe.test(textBlob(phone, sid)), 180000, "a5 output");
        await waitIdle(phone, sid, 60000);
        const opensAfter = phone.messages.filter((m) => m.type === "decision.open").length;
        if (opensAfter !== opensBefore) throw new Error("unexpected decision card");
        record("A5", true, useAdb ? "adb devices" : "where.exe cmd");
      } catch (e) {
        record("A5", false, String(e).slice(0, 400));
      }

      // —— A6 ——
      try {
        if (!sid || !claudePid) throw new Error("no session/pid");
        // 若卡在工具/选择，先 Esc 再关
        try {
          await phone.request({ type: "input.keys", v: 1, reqId: "a6-esc", sessionId: sid, keys: ["esc"] }, 10000);
          await Bun.sleep(800);
        } catch { /* */ }
        await phone.request({ type: "session.close", v: 1, reqId: "a6", sessionId: sid }, 60000);
        const t0 = Date.now();
        let gone = false;
        while (Date.now() - t0 < 5000) {
          if (!isPidAlive(claudePid)) { gone = true; break; }
          await Bun.sleep(200);
        }
        if (!gone) throw new Error(`claudePid ${claudePid} still alive`);
        record("A6", true, `claudePid ${claudePid} exited`);
        sid = "";
      } catch (e) {
        record("A6", false, String(e).slice(0, 300));
        if (claudePid && isPidAlive(claudePid)) {
          try { Bun.spawnSync(["taskkill", "/PID", String(claudePid), "/T", "/F"]); } catch { /* */ }
        }
      }

      // —— A7 ——
      try {
        const after = snapshotIntrusion(WS);
        const diffs = diffIntrusion(before, after);
        const bridge = pluginsContainBridge();
        const runEmpty = runDirEmpty();
        if (diffs.length || bridge.length || !runEmpty) {
          throw new Error(`diffs=${diffs.join(";")} bridge=${bridge.join(";")} runEmpty=${runEmpty}`);
        }
        record("A7", true, "无侵入 + run 空 + 无 bridge 插件注册");
      } catch (e) {
        record("A7", false, String(e).slice(0, 400));
      }

      // —— A8 ——
      try {
        const ver = Bun.spawnSync(["claude", "--version"], { stdout: "pipe", stderr: "pipe" });
        const v = (new TextDecoder().decode(ver.stdout) + new TextDecoder().decode(ver.stderr)).trim();
        record("A8", true, `claude --version=${v || "unknown"}；更换 Claude 版本后，重跑 bun tools/probes/run-all.ts --rerun 和本脚本即可判断兼容性`);
      } catch (e) {
        record("A8", false, String(e).slice(0, 200));
      }

      phone.close();
    } finally {
      try { daemon.kill(); } catch { /* */ }
    }
  } finally {
    try { hubProc.kill(); } catch { /* */ }
    await Bun.sleep(500);
  }

  const required = items.filter((i) => i.id !== "A8");
  const passed = required.every((i) => i.ok || i.skipped);
  const report = {
    at: new Date().toISOString(),
    appVersion: APP_VERSION,
    realCalls,
    home: HOME,
    items,
    passed,
    note: "更换 Claude 版本后，重跑 bun tools/probes/run-all.ts --rerun 和本脚本即可判断兼容性",
    claudeVersionHint: items.find((i) => i.id === "A8")?.detail ?? "",
  };
  mkdirSync(dirname(REPORT), { recursive: true });
  writeFileSync(REPORT, JSON.stringify(report, null, 2), "utf8");
  console.log(`\nreport → ${REPORT}`);
  console.log(passed ? "验收通过" : "验收未通过");
  process.exit(passed ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
