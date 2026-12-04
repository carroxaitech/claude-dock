import { test, expect, afterAll } from "bun:test";
import { decrypt, encrypt } from "../../../shared/src/index";
import { startStack, type Stack } from "./helpers";
import { connectPhone } from "../../../../tools/acceptance/phone-client";
import { loadIdentity, rotateIdentity, ensureLocal } from "../../src/identity";
import { decodeAgentData } from "../../../web/src/lib/hub-client";
import { writeAccessUrl, loadConfig } from "../../src/config";

let stack: Stack | null = null;
afterAll(async () => { if (stack) await stack.stop(); });

function isEnvelope(data: string): boolean {
  let o: unknown;
  try { o = JSON.parse(data); } catch { return false; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return false;
  const keys = Object.keys(o as object).sort();
  if (keys.join(",") !== "ct,e,iv") return false;
  const rec = o as { e: unknown; iv: unknown; ct: unknown };
  return rec.e === 1 && typeof rec.iv === "string" && typeof rec.ct === "string";
}

test("P13：e2e 帧仅 e/iv/ct，解密得业务；错 k 解不开；rotate 断旧链", async () => {
  const frames: Array<{ direction: string; connKind: string; data: string }> = [];
  stack = await startStack({
    e2e: true,
    onHubFrame: (direction, connKind, data) => { frames.push({ direction, connKind, data }); },
  });
  const s = stack;
  const id = loadIdentity(s.home)!;

  const ack = await s.phone.request({ type: "session.open", v: 1, reqId: "p13-open", cwd: s.workDir, continueLast: false }, 30000);
  expect(ack.type === "ack" && ack.ok).toBe(true);
  const sid = (ack as { sessionId: string }).sessionId;
  await s.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sid && m.session.state.phase === "idle", 30000);

  await s.phone.request({ type: "input.text", v: 1, reqId: "p13-multi", sessionId: sid, text: "multi" }, 15000);
  await s.phone.waitFor((m) => m.type === "blocks" && m.blocks.some((b) => b.kind === "assistant" && b.final), 30000);

  await s.phone.request({ type: "input.text", v: 1, reqId: "p13-perm", sessionId: sid, text: "perm echo hi" }, 15000);
  await s.phone.waitFor((m) => m.type === "decision.open", 15000);
  await s.phone.request({
    type: "decision.respond", v: 1, reqId: "p13-allow", sessionId: sid,
    decisionId: (s.phone.messages.filter((m) => m.type === "decision.open").at(-1) as { decision: { decisionId: string } }).decision.decisionId,
    answer: { action: "allow" },
  }, 15000);
  await s.phone.waitFor((m) => m.type === "blocks" && m.blocks.some((b) => b.kind === "tool" && b.status === "ok"), 20000);

  expect(frames.length).toBeGreaterThan(5);
  for (const f of frames) {
    expect(isEnvelope(f.data), `bad envelope: ${f.data.slice(0, 80)}`).toBe(true);
    const plain = await decrypt(id.e2eKey, id.deviceId, f.data);
    const parsed = JSON.parse(plain) as { type?: string };
    expect(typeof parsed.type).toBe("string");
  }
  const plainTypes = await Promise.all(frames.map(async (f) => {
    const plain = await decrypt(id.e2eKey, id.deviceId, f.data);
    return (JSON.parse(plain) as { type: string }).type;
  }));
  expect(plainTypes).toContain("blocks");
  expect(plainTypes).toContain("decision.open");
  expect(plainTypes).toContain("session.open");

  // 错 k：解密失败
  const sample = frames.find((f) => f.connKind === "agent")?.data ?? frames[0]!.data;
  const badAuth = { t: "x", k: id.e2eKey.replace(/.$/, (c) => (c === "A" ? "B" : "A")) };
  // 造一个确定错误的 key（同长度 base64url 乱序）
  const wrongK = id.e2eKey.split("").reverse().join("");
  const bad = await decodeAgentData(sample, { t: id.accessToken, k: wrongK === id.e2eKey ? `${id.e2eKey.slice(0, -1)}X` : wrongK }, id.deviceId);
  expect(bad).toBeNull();
  void badAuth;

  // pair --rotate：重载身份后旧 token 无法登录，新 token 可登录并解密
  const oldToken = id.accessToken;
  const oldKey = id.e2eKey;
  const next = rotateIdentity(s.home);
  writeAccessUrl(s.home, loadConfig(s.home), next);
  const local = ensureLocal(s.home);
  const reload = await fetch(`http://127.0.0.1:${local.port}/local/reload-identity`, {
    method: "POST", headers: { "x-cd-secret": local.secret },
  });
  expect(reload.ok).toBe(true);
  // 等守护进程用新身份重新连上 Hub
  const t0 = Date.now();
  while (s.daemon.hubLink.state !== "connected" && Date.now() - t0 < 10000) await Bun.sleep(50);
  expect(s.daemon.hubLink.state).toBe("connected");

  try { s.phone.close(); } catch { /* ignore */ }

  let oldOk = false;
  try {
    await connectPhone({ webBase: s.hubUrl, accessToken: oldToken, e2eKey: oldKey, deviceId: id.deviceId });
    oldOk = true;
  } catch { oldOk = false; }
  expect(oldOk).toBe(false);

  const phone2 = await connectPhone({
    webBase: s.hubUrl, accessToken: next.accessToken, e2eKey: next.e2eKey, deviceId: next.deviceId,
  });
  try {
    phone2.send({ type: "hello", v: 1, known: {} });
    await phone2.waitFor((m) => m.type === "snapshot" || m.type === "session.upsert", 15000);
    const enc = await encrypt(next.e2eKey, next.deviceId, JSON.stringify({ type: "hello", v: 1, known: {} }));
    expect(isEnvelope(enc)).toBe(true);
  } finally {
    phone2.close();
  }

  await s.stop();
  stack = null;
}, 120000);
