import { afterEach, describe, expect, test } from "bun:test";
import type { AgentMsg, Decision, SessionSummary } from "@claudedock/shared";
import { HubClient } from "../src/lib/hub-client";
import { decisionRecordLabel, enterSubmitted, isDesktopSiteMode, newSessionHint, pendingCount, recentPcClosed, terminalFontSize } from "../src/lib/format";
import { buildKeySpec, modsAfterKey } from "../src/lib/keyboard";
import { roundTarget } from "../src/lib/timeline";
import { applyAgentMsg, initialState, parseSessionCache, serializeSessionCache, store, WebStore } from "../src/state/store";

/** 可控的假 WebSocket：记录发送内容，由测试触发事件 */
class FakeWs {
  readyState = 1;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(d: string): void { this.sent.push(d); }
  close(): void { /* 由测试显式触发 onclose */ }
  push(obj: unknown): void { this.onmessage?.({ data: JSON.stringify(obj) }); }
}

function makeClient(): { client: HubClient; sockets: FakeWs[] } {
  const sockets: FakeWs[] = [];
  const client = new HubClient({
    getAuth: () => ({ t: "tok" }), wsUrl: "ws://test/ws",
    wsFactory: () => { const w = new FakeWs(); sockets.push(w); return w as unknown as WebSocket; },
  });
  return { client, sockets };
}
const types = (w: FakeWs) => w.sent.map((s) => JSON.parse(s) as { t: string; data?: string }).map((m) => (m.t === "to_agent" ? `to_agent:${(JSON.parse(m.data!) as { type: string }).type}` : m.t));

let active: HubClient | null = null;
afterEach(() => { active?.disconnect(); active = null; store.set({ ...initialState }); });

function summary(id: string, pending = 0): SessionSummary {
  return { sessionId: id, title: `t-${id}`, cwd: "C:\\w", origin: "phone", startedAt: 1, state: { phase: "idle", since: 1, activeTools: 0 }, pendingDecisions: pending, lastSeq: 0 };
}

describe("P17-S1 hub-client 错误分类", () => {
  test("电脑离线：不发 hello、device_offline 不产生 authError、等待中的请求立即失败", async () => {
    const { client, sockets } = makeClient(); active = client;
    client.connect();
    const ws = sockets[0]!;
    ws.onopen?.();
    ws.push({ t: "authed", deviceId: "pc-x", browser: "b1", deviceOnline: false });
    await Bun.sleep(10);
    expect(types(ws)).toEqual(["auth"]);
    const started = Date.now();
    const p = client.request({ type: "session.close", v: 1, reqId: "r1", sessionId: "s1" });
    await Bun.sleep(10);
    ws.push({ t: "error", code: "device_offline", message: "device offline" });
    const r = await p;
    expect(r).toMatchObject({ ok: false, code: "device_offline" });
    expect(Date.now() - started).toBeLessThan(1000);
    const s = store.getSnapshot();
    expect(s.authError).toBeNull();
    expect(s.deviceOnline).toBe(false);
  });

  test("电脑上线（authed 在线或 device online）才发 hello；其他 error 只记 lastError", async () => {
    const { client, sockets } = makeClient(); active = client;
    client.connect();
    const ws = sockets[0]!;
    ws.onopen?.();
    ws.push({ t: "authed", deviceId: "pc-x", browser: "b1", deviceOnline: false });
    ws.push({ t: "device", online: true });
    await Bun.sleep(10);
    expect(types(ws)).toEqual(["auth", "to_agent:hello"]);
    ws.push({ t: "error", code: "something_else", message: "x" });
    await Bun.sleep(10);
    expect(store.getSnapshot().authError).toBeNull();
    expect(store.getSnapshot().lastError).toBe("something_else");
  });

  test("1008 关闭（token 无效或已轮换）→ authError 且不再重连；普通断开会重连", async () => {
    const a = makeClient(); active = a.client;
    a.client.connect();
    a.sockets[0]!.onopen?.();
    a.sockets[0]!.onclose?.({ code: 1008, reason: "token_rotated" });
    expect(store.getSnapshot().authError).toBe("token_rotated");
    await Bun.sleep(1200);
    expect(a.sockets.length).toBe(1);
    a.client.disconnect(); store.set({ ...initialState });

    const b = makeClient(); active = b.client;
    b.client.connect();
    b.sockets[0]!.onopen?.();
    b.sockets[0]!.onclose?.({ code: 1006, reason: "" });
    expect(store.getSnapshot().authError).toBeNull();
    await Bun.sleep(1200);
    expect(b.sockets.length).toBe(2);
  });
});

describe("P17-S1 store", () => {
  test("snapshot 是在线会话的唯一依据：离线期间结束的会话被移除", () => {
    let s = applyAgentMsg(initialState, { type: "snapshot", v: 1, device: { name: "pc", workDirs: [], allowAnyDir: false }, sessions: [summary("a"), summary("b")] });
    s = applyAgentMsg(s, { type: "decision.open", v: 1, sessionId: "b", decision: { decisionId: "d1", kind: "question", toolName: "AskUserQuestion", title: "Pick", inputPreview: "", createdAt: 1, canAllowSession: false } as Decision });
    s = applyAgentMsg(s, { type: "snapshot", v: 1, device: { name: "pc", workDirs: ["C:\\w"], allowAnyDir: false }, sessions: [summary("a")] });
    expect(s.sessionOrder).toEqual(["a"]);
    expect(Object.keys(s.sessions)).toEqual(["a"]);
    expect(s.decisions.b).toBeUndefined();
    expect(s.device?.workDirs).toEqual(["C:\\w"]);
  });

  test("decision.closed 记录会话与标题，供撤销提示使用", () => {
    let s = applyAgentMsg(initialState, { type: "decision.open", v: 1, sessionId: "a", decision: { decisionId: "d1", kind: "question", toolName: "AskUserQuestion", title: "Pick a color", inputPreview: "", createdAt: 1, canAllowSession: false } as Decision });
    s = applyAgentMsg(s, { type: "decision.closed", v: 1, sessionId: "a", decisionId: "d1", outcome: "cancelled", by: "pc" } as AgentMsg);
    expect(s.decisions.a).toEqual([]);
    expect(s.closedNotes.d1).toMatchObject({ by: "pc", sessionId: "a", title: "Pick a color" });
    const notes = recentPcClosed(s.closedNotes, "a", Date.now());
    expect(notes.map((n) => n.text)).toEqual(["已在电脑上处理：Pick a color"]);
    expect(recentPcClosed(s.closedNotes, "a", Date.now() + 9000)).toEqual([]);
    expect(recentPcClosed(s.closedNotes, "other", Date.now())).toEqual([]);
  });

  test("会话摘要缓存：序列化往返、坏数据返回 null、离线种子化不覆盖已有快照", () => {
    const state = { device: { name: "pc", workDirs: ["C:\\w"], allowAnyDir: false }, sessions: { a: summary("a") }, sessionOrder: ["a", "ghost"] };
    const parsed = parseSessionCache(serializeSessionCache(state));
    expect(parsed?.sessionOrder).toEqual(["a"]);
    expect(parsed?.device?.name).toBe("pc");
    expect(parseSessionCache("not json")).toBeNull();
    expect(parseSessionCache(JSON.stringify({ sessions: 1 }))).toBeNull();
    const st = new WebStore();
    st.seedSessions(parsed!);
    expect(st.getSnapshot().sessionOrder).toEqual(["a"]);
    expect(st.getSnapshot().deviceOnline).toBe(false);
    st.apply({ type: "snapshot", v: 1, device: { name: "pc2", workDirs: [], allowAnyDir: false }, sessions: [] });
    st.seedSessions(parsed!);
    expect(st.getSnapshot().sessionOrder).toEqual([]);
    expect(st.getSnapshot().device?.name).toBe("pc2");
  });
});

describe("P17-S6 上一轮 / 下一轮", () => {
  test("以可视区域第一项为基准", () => {
    const users = [0, 4, 8, 12];
    expect(roundTarget(users, 10, -1)).toBe(8);
    expect(roundTarget(users, 8, -1)).toBe(4);
    expect(roundTarget(users, 0, -1)).toBe(0);
    expect(roundTarget(users, 4, 1)).toBe(8);
    expect(roundTarget(users, 12, 1)).toBe("bottom");
    expect(roundTarget([], 3, -1)).toBeNull();
  });
});

describe("P17-S8 新建会话面板的目录提示", () => {
  test("没有常用目录时不能打开并提示先在电脑上配置", () => {
    expect(newSessionHint({ workDirs: [], allowAnyDir: false })).toMatchObject({ canOpen: false });
    expect(newSessionHint({ workDirs: [], allowAnyDir: false }).hint).toContain("电脑上");
    expect(newSessionHint({ workDirs: ["C:\\w"], allowAnyDir: false })).toEqual({ canOpen: true, hint: null });
    expect(newSessionHint({ workDirs: [], allowAnyDir: true })).toEqual({ canOpen: true, hint: null });
    expect(newSessionHint(null).canOpen).toBe(false);
  });
});

describe("P18 手机体验", () => {
  test("虚拟键盘回车：只在末尾多一个换行时视为发送", () => {
    expect(enterSubmitted("hello", "hello\n")).toBe(true);
    expect(enterSubmitted("", "\n")).toBe(false);
    expect(enterSubmitted("a\nb", "a\nb\nc")).toBe(false);
    expect(enterSubmitted("hello", "hel\nlo")).toBe(false);
  });
  test("桌面版网站检测：手机屏幕上排版宽度远大于屏幕宽度", () => {
    expect(isDesktopSiteMode(980, 412)).toBe(true);
    expect(isDesktopSiteMode(412, 412)).toBe(false);
    expect(isDesktopSiteMode(1920, 1920)).toBe(false);
    expect(isDesktopSiteMode(980, 0)).toBe(false);
  });
  test("终端字号撑满宽度且不截断", () => {
    const f = terminalFontSize(412, 500, 46, 20);
    expect(f * 0.6 * 46).toBeLessThanOrEqual(412);
    expect(terminalFontSize(412, 500, 140, 40) * 0.6 * 140).toBeLessThanOrEqual(412);
    expect(terminalFontSize(2000, 2000, 40, 12)).toBe(16);
  });
  test("电脑键盘：修饰键一次性或组合键模式保持；Shift 对符号取上档字符", () => {
    expect(buildKeySpec("c", { ctrl: true, shift: false, alt: false })).toEqual({ key: "c", ctrl: true });
    expect(buildKeySpec("h", { ctrl: false, shift: true, alt: false })).toEqual({ key: "h", shift: true });
    expect(buildKeySpec("-", { ctrl: false, shift: true, alt: false }, "_")).toEqual({ key: "_" });
    expect(buildKeySpec("f5", { ctrl: false, shift: false, alt: true })).toEqual({ key: "f5", alt: true });
    expect(modsAfterKey({ ctrl: true, shift: false, alt: false }, false)).toEqual({ ctrl: false, shift: false, alt: false });
    expect(modsAfterKey({ ctrl: true, shift: false, alt: false }, true)).toEqual({ ctrl: true, shift: false, alt: false });
  });
});

describe("P17-S1 文案与计数", () => {
  test("待处理数不重复计数", () => {
    expect(pendingCount(1, 1)).toBe(1);
    expect(pendingCount(0, 2)).toBe(2);
    expect(pendingCount(3, undefined)).toBe(3);
  });
  test("选择记录文案", () => {
    expect(decisionRecordLabel("cancelled", "pc")).toBe("已在电脑上处理");
    expect(decisionRecordLabel("answered", "phone")).toBe("已回答（手机）");
    expect(decisionRecordLabel("timeout", "system")).toBe("已超时");
  });
});

describe("P18-S6 卡片同步", () => {
  const dec = (id: string, createdAt: number) => ({ decisionId: id, kind: "question", toolName: "AskUserQuestion", title: "Pick", inputPreview: "", createdAt, canAllowSession: false }) as Decision;
  test("decision.pending 是权威清单：离线期间已关闭的卡片被清掉", () => {
    let s = applyAgentMsg(initialState, { type: "decision.open", v: 1, sessionId: "a", decision: dec("old", 1) });
    s = applyAgentMsg(s, { type: "decision.pending", v: 1, sessionId: "a", decisions: [] });
    expect(s.decisions.a).toEqual([]);
    s = applyAgentMsg(s, { type: "decision.pending", v: 1, sessionId: "a", decisions: [dec("n2", 5), dec("n1", 3)] });
    expect(s.decisions.a!.map((d) => d.decisionId)).toEqual(["n1", "n2"]);
  });

  test("切回前台：连接正常时重新 hello；4 秒无回应则丢弃旧连接并重连", async () => {
    const { client, sockets } = makeClient(); active = client;
    client.connect();
    const ws = sockets[0]!;
    ws.onopen?.();
    ws.push({ t: "authed", deviceId: "pc-x", browser: "b1", deviceOnline: true });
    await Bun.sleep(10);
    const helloCount = () => types(ws).filter((t) => t === "to_agent:hello").length;
    const before = helloCount();
    client.resumeCheck();
    await Bun.sleep(10);
    expect(types(ws)).toContain("ping");
    expect(helloCount()).toBe(before + 1);
    // 有回应：不重连
    ws.push({ t: "pong" });
    await Bun.sleep(4200);
    expect(sockets.length).toBe(1);
    // 无回应：4 秒后重连
    client.resumeCheck();
    await Bun.sleep(4200);
    expect(sockets.length).toBe(2);
    expect(ws.onmessage).toBeNull();
  }, 15000);
});

describe("P18-S8 选择卡片参数紧凑显示", () => {
  test("简单对象按“名: 值”行显示，单个参数只显示值；复杂或截断的保持原样", async () => {
    const { compactInput } = await import("../src/lib/format");
    expect(compactInput(JSON.stringify({ command: "echo hi" }, null, 2))).toBe("echo hi");
    expect(compactInput(JSON.stringify({ command: "rm x", description: "删除", timeout: 5 }))).toBe("command: rm x\ndescription: 删除\ntimeout: 5");
    expect(compactInput(JSON.stringify({ a: { b: 1 } }))).toBeNull();
    expect(compactInput("{\"command\": \"echo")).toBeNull();
    expect(compactInput("[1,2]")).toBeNull();
  });
});
