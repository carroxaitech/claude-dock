import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import type { AgentMsg, BrowserMsg, SessionSummary } from "@claudedock/shared";
import { Registry, pushTag, type HostSocket } from "../src/daemon/registry";

function fakeWs() { const sent: string[] = []; const ws: HostSocket & { sent: string[]; parsed: () => unknown[] } = { sent, send(d: string) { sent.push(d); }, parsed: () => sent.map((s) => JSON.parse(s)) }; return ws; }
function summary(id: string): SessionSummary { return { sessionId: id, title: "proj · abcd1234", cwd: "C:\\proj", origin: "pc", startedAt: 1000, state: { phase: "idle", since: 1000, activeTools: 0 }, pendingDecisions: 0, lastSeq: 3 }; }
function setup(notify = { decision: true, done: false, error: true }) {
  const toBrowser: { to: string; msg: AgentMsg }[] = [];
  const pushes: { kind: string; tag: string }[] = [];
  const crashes: { sessionId: string; claudePid: number | undefined }[] = [];
  const reg = new Registry({ device: { name: "pc1", workDirs: ["C:\\proj"], allowAnyDir: false }, notify, sendToBrowser: (to, msg) => { toBrowser.push({ to, msg }); }, sendPush: (kind, tag) => pushes.push({ kind, tag }), onCrash: (sessionId, claudePid) => { crashes.push({ sessionId, claudePid }); } });
  return { reg, toBrowser, pushes, crashes };
}

test("hello 同步：snapshot 只发请求浏览器，宿主收到 daemon.sync", async () => {
  const { reg, toBrowser } = setup();
  const host = fakeWs();
  reg.handleHostMessage(host, { t: "host.hello", sessionId: "s1", cwd: "C:\\proj", origin: "pc", hostPid: 11, startedAt: 1000 });
  reg.handleHostMessage(host, { t: "host.summary", session: summary("s1") });
  expect(toBrowser).toHaveLength(1); // session.upsert 广播
  expect(toBrowser[0]!.msg.type).toBe("session.upsert");
  toBrowser.length = 0; host.sent.length = 0;
  await reg.handleBrowserMsg("browser-1", { type: "hello", v: 1, known: { s1: 42 } } as BrowserMsg);
  expect(toBrowser).toHaveLength(1);
  expect(toBrowser[0]!.to).toBe("browser-1");
  expect(toBrowser[0]!.msg.type).toBe("snapshot");
  if (toBrowser[0]!.msg.type === "snapshot") expect(toBrowser[0]!.msg.sessions[0]!.sessionId).toBe("s1");
  expect(host.parsed()).toEqual([{ t: "daemon.sync", browser: "browser-1", lastSeq: 42 }]);
  // 未知会话 sync 默认 0
  host.sent.length = 0;
  await reg.handleBrowserMsg("browser-2", { type: "hello", v: 1, known: {} } as BrowserMsg);
  expect(host.parsed()).toEqual([{ t: "daemon.sync", browser: "browser-2", lastSeq: 0 }]);
});

test("路由：session 消息转发对应宿主，缺失时 ack not_found，close 转 daemon.close", async () => {
  const { reg, toBrowser } = setup();
  const host = fakeWs();
  reg.handleHostMessage(host, { t: "host.hello", sessionId: "s1", cwd: "C:\\proj", origin: "pc", hostPid: 11, startedAt: 1000 });
  await reg.handleBrowserMsg("b1", { type: "input.text", v: 1, reqId: "r1", sessionId: "s1", text: "hi" } as BrowserMsg);
  expect(host.parsed()).toEqual([{ t: "daemon.in", from: "b1", msg: { type: "input.text", v: 1, reqId: "r1", sessionId: "s1", text: "hi" } }]);
  await reg.handleBrowserMsg("b1", { type: "input.text", v: 1, reqId: "r2", sessionId: "nope", text: "hi" } as BrowserMsg);
  expect(toBrowser.at(-1)!.msg).toEqual({ type: "ack", v: 1, reqId: "r2", ok: false, code: "not_found" });
  host.sent.length = 0;
  await reg.handleBrowserMsg("b1", { type: "session.close", v: 1, reqId: "r3", sessionId: "s1" } as BrowserMsg);
  expect(host.parsed()).toEqual([{ t: "daemon.close" }]);
  // 关闭确认在宿主真实退出时回执
  reg.handleHostMessage(host, { t: "host.ended", reason: "closed", exitCode: 0 });
  reg.handleHostClose(host);
  expect(toBrowser.some((x) => x.to === "b1" && x.msg.type === "ack" && x.msg.reqId === "r3" && x.msg.ok === true)).toBe(true);
  // 后续 host.out 测试重新注册宿主
  const host2 = fakeWs();
  reg.handleHostMessage(host2, { t: "host.hello", sessionId: "s1", cwd: "C:\\proj", origin: "pc", hostPid: 12, startedAt: 1001 });
  // session.open 无启动器时 launch_failed
  await reg.handleBrowserMsg("b1", { type: "session.open", v: 1, reqId: "r4", cwd: "C:\\proj", continueLast: false } as BrowserMsg);
  expect(toBrowser.at(-1)!.msg).toMatchObject({ type: "ack", reqId: "r4", ok: false, code: "launch_failed" });
  // host.out 定向转发
  reg.handleHostMessage(host2, { t: "host.out", to: "b1", msg: { type: "state", v: 1, sessionId: "s1", state: { phase: "idle", since: 1, activeTools: 0 } } });
  expect(toBrowser.at(-1)).toEqual({ to: "b1", msg: { type: "state", v: 1, sessionId: "s1", state: { phase: "idle", since: 1, activeTools: 0 } } });
});

test("崩溃处理与 push 过滤/tag", async () => {
  const { reg, toBrowser, pushes, crashes } = setup();
  const host = fakeWs();
  reg.handleHostMessage(host, { t: "host.hello", sessionId: "s1", cwd: "C:\\proj", origin: "pc", hostPid: 11, startedAt: 1000 });
  reg.handleHostMessage(host, { t: "host.claude", claudePid: 999 });
  expect(reg.getClaudePid("s1")).toBe(999);
  reg.handleHostMessage(host, { t: "host.push", kind: "decision" });
  reg.handleHostMessage(host, { t: "host.push", kind: "done" }); // notify.done=false 应过滤
  expect(pushes).toEqual([{ kind: "decision", tag: createHash("sha256").update("s1").digest("hex").slice(0, 16) }]);
  expect(pushTag("s1")).toBe(pushes[0]!.tag);
  reg.handleHostClose(host);
  expect(crashes).toEqual([{ sessionId: "s1", claudePid: 999 }]);
  expect(toBrowser.at(-1)!.msg).toEqual({ type: "session.removed", v: 1, sessionId: "s1", reason: "crashed" });
  expect(reg.sessionCount).toBe(0);
  // 正常结束不触发看门狗
  const host2 = fakeWs();
  reg.handleHostMessage(host2, { t: "host.hello", sessionId: "s2", cwd: "C:\\proj", origin: "phone", hostPid: 12, startedAt: 2000 });
  reg.handleHostMessage(host2, { t: "host.ended", reason: "exited", exitCode: 0 });
  reg.handleHostClose(host2);
  expect(crashes).toHaveLength(1);
  expect(toBrowser.at(-1)!.msg).toEqual({ type: "session.removed", v: 1, sessionId: "s2", reason: "exited" });
});
