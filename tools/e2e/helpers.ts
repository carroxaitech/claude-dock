import { expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, "..", "..");
const ROOT = resolve(SRC, "..");
export const E2E = join(ROOT, "tmp", "e2e");
export const SHOTS = join(E2E, "shots");

export interface E2eMeta {
  home: string;
  workDir: string;
  fakeProjects: string;
  hubPort: number;
  hubUrl: string;
  localPort: number;
  localSecret: string;
  deviceId: string;
  accessToken: string;
  e2eKey: string;
}

export function readUrl(): string {
  return readFileSync(join(E2E, "url.txt"), "utf8").trim();
}
export function readControlPort(): number {
  return Number(readFileSync(join(E2E, "control.txt"), "utf8").trim());
}
export function readMeta(): E2eMeta {
  return JSON.parse(readFileSync(join(E2E, "meta.json"), "utf8")) as E2eMeta;
}

export async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
}

export type CdState = {
  deviceOnline: boolean;
  sessionOrder: string[];
  sessions: Record<string, { title: string; cwd: string; state: { phase: string }; lastSeq?: number }>;
  blocks: Record<string, Array<{ id: string; kind: string; seq: number; status?: string; error?: string; name?: string; output?: string; final?: boolean; markdown?: string; text?: string; title?: string }>>;
  decisions: Record<string, Array<{ decisionId: string; kind: string; title: string }>>;
  closedNotes: Record<string, { outcome: string; by: string }>;
  states: Record<string, { phase: string; label?: string; since: number }>;
  lastSeq: Record<string, number>;
  terminalStatus: Record<string, { open: boolean; narrow: boolean; cols: number; rows: number }>;
  terminalFrames: Record<string, { cols: number; rows: number; lines: Array<{ row: number; cells: Array<[string, ...unknown[]]> }> }>;
  authError: string | null;
};

export async function getState(page: Page): Promise<CdState> {
  return page.evaluate(() => {
    const s = (window as unknown as { __cdStore?: { getSnapshot: () => CdState } }).__cdStore;
    if (!s) throw new Error("__cdStore missing");
    return s.getSnapshot();
  });
}

export async function waitFor(page: Page, pred: (s: CdState) => boolean, timeoutMs = 30000, label = "condition"): Promise<CdState> {
  const t0 = Date.now();
  let last: CdState | null = null;
  while (Date.now() - t0 < timeoutMs) {
    last = await getState(page);
    if (pred(last)) return last;
    await page.waitForTimeout(150);
  }
  throw new Error(`timeout waiting for ${label}`);
}

export async function openPaired(page: Page): Promise<string> {
  const url = readUrl();
  // 清掉上一用例残留的 localStorage，避免旧 token
  await page.goto("about:blank");
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Claude Dock" })).toBeVisible({ timeout: 15000 });
  await waitFor(page, (s) => s.deviceOnline === true, 30000, "device online");
  await expect(page.getByText("● 在线")).toBeVisible({ timeout: 5000 });
  return url;
}

export async function openNewSession(page: Page): Promise<string> {
  await page.getByRole("button", { name: "＋ 新建会话" }).click();
  await page.getByRole("dialog", { name: "新建会话" }).waitFor();
  await page.getByRole("button", { name: "打开" }).click();
  await page.waitForURL(/\/s\//, { timeout: 30000 });
  const m = page.url().match(/\/s\/([^/?#]+)/);
  if (!m) throw new Error("no session id in url");
  const sid = decodeURIComponent(m[1]!);
  await waitFor(page, (s) => s.states[sid]?.phase === "idle" || s.sessions[sid]?.state.phase === "idle", 45000, "session idle");
  return sid;
}

export async function sendText(page: Page, text: string): Promise<void> {
  const box = page.locator(".input-text");
  await box.fill(text);
  // 终端面板盖住「发送」按钮时 click 会一直等可点；回车走 InputBar 的 keydown 更稳
  await box.press("Enter");
}

export async function waitIdle(page: Page, sid: string, timeoutMs = 45000): Promise<void> {
  await waitFor(page, (s) => (s.states[sid]?.phase ?? s.sessions[sid]?.state.phase) === "idle", timeoutMs, "idle");
}

export async function waitDecision(page: Page, sid: string, kind?: string, timeoutMs = 30000): Promise<void> {
  await waitFor(page, (s) => {
    const list = s.decisions[sid] ?? [];
    return kind ? list.some((d) => d.kind === kind) : list.length > 0;
  }, timeoutMs, `decision ${kind ?? ""}`);
}

export async function ptyWrite(sessionId: string, data: string): Promise<void> {
  const port = readControlPort();
  const r = await fetch(`http://127.0.0.1:${port}/pty-write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, data }),
  });
  if (!r.ok) throw new Error(`pty-write failed ${r.status}`);
}

async function control(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const port = readControlPort();
  const r = await fetch(`http://127.0.0.1:${port}${path}`, init);
  if (!r.ok) throw new Error(`control ${path} failed ${r.status}`);
  return (await r.json()) as Record<string, unknown>;
}
export async function sessionInfo(sessionId: string): Promise<{ claudePid: number | null; hostPid: number | null }> {
  const j = await control(`/session-info?sessionId=${encodeURIComponent(sessionId)}`);
  return { claudePid: (j.claudePid as number | null) ?? null, hostPid: (j.hostPid as number | null) ?? null };
}
export async function stopDaemon(): Promise<void> { await control("/stop-daemon", { method: "POST" }); }
export async function startDaemon(): Promise<void> {
  const j = await control("/start-daemon", { method: "POST" });
  if (!j.ok) throw new Error("daemon did not reconnect");
}
export async function setWorkDirs(workDirs: string[]): Promise<void> {
  await control("/set-workdirs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workDirs }) });
}
export async function setFakeEnv(key: string, value: string | null): Promise<void> {
  await control("/set-env", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, value }) });
}
/** 进程是否存在（tasklist），E14 用 */
export function pidAlive(pid: number): boolean {
  const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" });
  return out.split(/\r?\n/).some((line) => {
    const cols = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");
    return Number(cols[1]) === pid;
  });
}

export async function restartHub(): Promise<void> {
  const port = readControlPort();
  const r = await fetch(`http://127.0.0.1:${port}/restart-hub`, { method: "POST" });
  if (!r.ok) throw new Error(`restart-hub failed ${r.status}`);
}

export function frameText(s: CdState, sid: string): string {
  const f = s.terminalFrames[sid];
  if (!f) return "";
  const lines: string[] = [];
  for (const line of f.lines) {
    // 空格在帧里常以 text="" + width=N 表示（旧 LiveTerminal 同款）
    lines.push(line.cells.map((c) => {
      const t = c[0] ?? "";
      const w = Math.max(1, Number(c[4] ?? 1));
      return t.length ? t : " ".repeat(w);
    }).join(""));
  }
  return lines.join("\n");
}

export function fakeColsHint(fakeProjects: string, sessionId: string): number | null {
  // fake 把 cols 记在自身；此处用 jsonl 不存 cols。留给 store.terminalStatus 断言。
  void fakeProjects; void sessionId;
  return null;
}

export function ensureShotsDir(): void {
  mkdirSync(SHOTS, { recursive: true });
  if (!existsSync(E2E)) mkdirSync(E2E, { recursive: true });
}
