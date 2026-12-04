import { test, expect, afterAll } from "bun:test";
import { startHookServer, type HookEventRecord } from "../src/session/hook-server";
import { waitFor } from "./util";

const servers: Array<{ stop: () => void }> = [];
afterAll(() => servers.forEach((s) => s.stop()));

test("token 校验、大小限制、非 POST 拒绝", async () => {
  const srv = startHookServer({ token: "test-token" });
  servers.push(srv);
  expect(srv.base).toBe(`http://127.0.0.1:${srv.port}/hook/test-token`);
  const bad = await fetch(`http://127.0.0.1:${srv.port}/hook/wrong/PreToolUse`, { method: "POST", body: "{}" });
  expect(bad.status).toBe(403);
  const get = await fetch(srv.url("PreToolUse"));
  expect(get.status).toBe(404);
  const big = "x".repeat(2 * 1024 * 1024 + 1);
  const tooBig = await fetch(srv.url("PreToolUse"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data: big }) });
  expect(tooBig.status).toBe(413);
  const ok = await fetch(srv.url("PreToolUse"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool_name: "Bash" }) });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({});
});

test("并发 50 个请求正确分发，PermissionRequest 等待决定，abort 通知", async () => {
  const events: HookEventRecord[] = [];
  let abortBody: Record<string, unknown> | null = null;
  let resolvePerm: ((v: unknown) => void) | null = null;
  const srv = startHookServer({
    onEvent: (rec) => { events.push(rec); },
    onPermissionRequest: () => new Promise((res) => { resolvePerm = res; }),
    onPermissionAbort: (body) => { abortBody = body; },
  });
  servers.push(srv);
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) =>
    fetch(srv.url("PreToolUse"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool_name: "Bash", n: i }) })
      .then(async (r) => ({ status: r.status, body: await r.json() as unknown })),
  ));
  expect(results.every((r) => r.status === 200)).toBe(true);
  await waitFor(() => events.length === 50, 5000);
  expect(new Set(events.map((e) => (e.body as { n: number }).n)).size).toBe(50);
  expect(events.every((e) => e.event === "PreToolUse")).toBe(true);

  // PermissionRequest 挂起直到决定
  const permP = fetch(srv.url("PermissionRequest"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool_name: "AskUserQuestion" }) })
    .then(async (r) => (await r.json()) as Record<string, unknown>);
  await waitFor(() => resolvePerm !== null, 5000);
  resolvePerm!({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  const permOut = await permP;
  expect((permOut.hookSpecificOutput as Record<string, unknown>).hookEventName).toBe("PermissionRequest");

  // abort：客户端断开后 onPermissionAbort 收到
  abortBody = null;
  resolvePerm = null;
  const ctl = new AbortController();
  const abortP = fetch(srv.url("PermissionRequest"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool_name: "Bash", marker: "abort-me" }), signal: ctl.signal })
    .catch(() => null);
  await waitFor(() => resolvePerm !== null, 5000);
  // provider 仍挂起时客户端中止；服务端应在挂起期间收到 abort 通知（provider 故意不 resolve）
  ctl.abort();
  await abortP;
  await waitFor(() => abortBody !== null, 5000);
  expect((abortBody as unknown as Record<string, unknown>).marker).toBe("abort-me");
});

test("handler 抛错时仍响应 200 {}", async () => {
  const srv = startHookServer({
    onEvent: () => { throw new Error("boom"); },
    onPermissionRequest: async () => { throw new Error("boom2"); },
  });
  servers.push(srv);
  const r1 = await fetch(srv.url("Stop"), { method: "POST", body: JSON.stringify({ x: 1 }) });
  expect(r1.status).toBe(200);
  expect(await r1.json()).toEqual({});
  const r2 = await fetch(srv.url("PermissionRequest"), { method: "POST", body: JSON.stringify({ x: 1 }) });
  expect(r2.status).toBe(200);
  expect(await r2.json()).toEqual({});
});
