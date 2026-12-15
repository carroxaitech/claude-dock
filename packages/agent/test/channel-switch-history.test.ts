import { afterAll, describe, expect, test } from "bun:test";
import type { Block, SessionSummary } from "@claudedock/shared";
import { ChannelBridge, extractLastQARounds } from "../src/daemon/channels/bridge";
import { saveChannelsState } from "../src/daemon/channels/store";
import type { ChatEvent, ChatMessage, ChatTransport } from "../src/daemon/channels/types";
import { cleanupDir, tmpDir } from "./util";

const dirs: string[] = [];
afterAll(() => dirs.forEach(cleanupDir));

function mkTransport(name: "feishu" | "telegram") {
  const sent: ChatMessage[] = [];
  let emit: ((e: ChatEvent) => void) | null = null;
  const transport: ChatTransport = {
    name,
    maxText: 3500,
    start(onEvent) { emit = onEvent; },
    stop() {},
    async send(_chatId, msg) { sent.push(msg); return `m-${sent.length}`; },
    async edit() {},
    async ackButton() {},
    async sendFile() { return "f-1"; },
  };
  return { transport, sent, trigger: (e: ChatEvent) => emit?.(e) };
}

function mkSummary(sid: string, title: string): SessionSummary {
  return {
    sessionId: sid,
    title,
    cwd: "D:\\Project",
    origin: "pc",
    startedAt: 1000,
    state: { phase: "idle", since: 1000, activeTools: 0 },
    pendingDecisions: 0,
    lastSeq: 0,
  };
}

describe("TG / 飞书切换会话固定发最后两轮问答", () => {
  test("extractLastQARounds 精确保留最后 2 轮问答并忽略工具块", () => {
    const blocks: Block[] = [
      { id: "u1", seq: 1, order: 1, ts: 1, kind: "user", text: "第一问", origin: "pc" },
      { id: "a1", seq: 2, order: 2, ts: 2, kind: "assistant", markdown: "第一答", final: true },
      { id: "u2", seq: 3, order: 3, ts: 3, kind: "user", text: "第二问", origin: "pc" },
      { id: "t2", seq: 4, order: 4, ts: 4, kind: "tool", toolUseId: "t2", name: "Bash", category: "shell", title: "ls", inputPreview: "", status: "ok", startedAt: 4, hasFull: false },
      { id: "a2", seq: 5, order: 5, ts: 5, kind: "assistant", markdown: "第二答", final: true },
      { id: "u3", seq: 6, order: 6, ts: 6, kind: "user", text: "第三问", origin: "phone" },
      { id: "a3-draft", seq: 7, order: 7, ts: 7, kind: "assistant", markdown: "第三答草稿", final: false },
      { id: "a3", seq: 8, order: 8, ts: 8, kind: "assistant", markdown: "第三答最终", final: true },
    ];
    const rounds = extractLastQARounds(blocks, 2);
    expect(rounds).toEqual([
      { user: "第二问", assistant: "第二答" },
      { user: "第三问", assistant: "第三答最终" },
    ]);
  });

  for (const ch of ["feishu", "telegram"] as const) {
    test(`${ch} 点击 /list 切换已有会话时固定发送最后 2 轮问答，空会话仅提示当前会话`, async () => {
      const home = tmpDir(`ch-sw-${ch}`);
      dirs.push(home);
      saveChannelsState(home, { bindings: { [ch]: { chatId: "chat-1", userId: "user-1", boundAt: 1000 } } });
      const { transport, sent, trigger } = mkTransport(ch);
      const bridge = new ChannelBridge({
        home,
        transport,
        deviceName: () => "test-pc",
        sendToDaemon: () => {},
        syncTimeoutMs: 20,
      });
      bridge.start();
      bridge.deliver({
        type: "snapshot",
        v: 1,
        device: {
          name: "test-pc", workDirs: ["D:\\Project"], allowAnyDir: false,
        },
        sessions: [mkSummary("s-hist", "老会话"), mkSummary("s-empty", "空会话")],
      });
      // 模拟宿主通过 hello/sync 推送的历史 blocks（3 轮问答）
      bridge.deliver({
        type: "blocks",
        v: 1,
        sessionId: "s-hist",
        reset: true,
        blocks: [
          { id: "u1", seq: 1, order: 1, ts: 1, kind: "user", text: "Q1 旧问题", origin: "pc" },
          { id: "a1", seq: 2, order: 2, ts: 2, kind: "assistant", markdown: "A1 旧回答", final: true },
          { id: "u2", seq: 3, order: 3, ts: 3, kind: "user", text: "Q2 倒数第二问", origin: "pc" },
          { id: "a2", seq: 4, order: 4, ts: 4, kind: "assistant", markdown: "A2 倒数第二答", final: true },
          { id: "u3", seq: 5, order: 5, ts: 5, kind: "user", text: "Q3 最后一问", origin: "phone" },
          { id: "a3", seq: 6, order: 6, ts: 6, kind: "assistant", markdown: "A3 最后一答", final: true },
        ],
      });

      // 发送 /list 获取切换按钮
      trigger({ kind: "text", chatId: "chat-1", userId: "user-1", text: "/list" });
      await Bun.sleep(30);
      const listMsg = sent[sent.length - 1]!;
      const allBtns = (listMsg.buttons ?? []).flat();
      const histBtn = allBtns.find((b) => b.text.includes("老会话"));
      const emptyBtn = allBtns.find((b) => b.text.includes("空会话"));
      expect(histBtn).toBeDefined();
      expect(emptyBtn).toBeDefined();

      // 切换到有历史的会话 → 固定发最后 2 轮（Q2/A2 与 Q3/A3，不含 Q1/A1）
      sent.length = 0;
      trigger({ kind: "button", chatId: "chat-1", userId: "user-1", callbackId: "cb-1", messageId: "m-list", data: histBtn!.data });
      await Bun.sleep(30);
      const joined = sent.map((m) => m.text).join("\n");
      expect(joined).toContain("最近 2 轮问答");
      expect(joined).toContain("Q2 倒数第二问");
      expect(joined).toContain("A2 倒数第二答");
      expect(joined).toContain("Q3 最后一问");
      expect(joined).toContain("A3 最后一答");
      expect(joined).not.toContain("Q1 旧问题");

      // 切换到空会话 → 正常提示当前会话
      sent.length = 0;
      trigger({ kind: "button", chatId: "chat-1", userId: "user-1", callbackId: "cb-2", messageId: "m-list", data: emptyBtn!.data });
      await Bun.sleep(30);
      expect(sent[sent.length - 1]?.text).toContain("当前会话：空会话");

      bridge.stop();
    });
  }

  test("本地尚无历史缓存（如守护进程重启后宿主重连）时，切换会话按需触发 hello 同步并发送最后 2 轮问答", async () => {
    const home = tmpDir("ch-sw-ondemand");
    dirs.push(home);
    saveChannelsState(home, { bindings: { telegram: { chatId: "chat-1", userId: "user-1", boundAt: 1000 } } });
    const { transport, sent, trigger } = mkTransport("telegram");
    let bridgeRef: ChannelBridge | null = null;
    const bridge = new ChannelBridge({
      home,
      transport,
      deviceName: () => "test-pc",
      syncTimeoutMs: 500,
      sendToDaemon: (_from, msg) => {
        if (msg.type === "hello") {
          setTimeout(() => {
            bridgeRef?.deliver({
              type: "blocks",
              v: 1,
              sessionId: "s-reconn",
              reset: true,
              blocks: [
                { id: "u1", seq: 1, order: 1, ts: 1, kind: "user", text: "重连前第1问", origin: "pc" },
                { id: "a1", seq: 2, order: 2, ts: 2, kind: "assistant", markdown: "重连前第1答", final: true },
                { id: "u2", seq: 3, order: 3, ts: 3, kind: "user", text: "重连前第2问", origin: "pc" },
                { id: "a2", seq: 4, order: 4, ts: 4, kind: "assistant", markdown: "重连前第2答", final: true },
              ],
            });
          }, 10);
        }
      },
    });
    bridgeRef = bridge;
    bridge.start();
    // 模拟宿主在 start() 之后重连：只收到 session.upsert，未预先收到 blocks
    bridge.deliver({ type: "session.upsert", v: 1, session: mkSummary("s-reconn", "重连会话") });

    trigger({ kind: "text", chatId: "chat-1", userId: "user-1", text: "/list" });
    await Bun.sleep(30);
    const btn = (sent[sent.length - 1]!.buttons ?? []).flat().find((b) => b.text.includes("重连会话"));
    expect(btn).toBeDefined();

    sent.length = 0;
    trigger({ kind: "button", chatId: "chat-1", userId: "user-1", callbackId: "cb-r", messageId: "m-1", data: btn!.data });
    await Bun.sleep(60);
    const joined = sent.map((m) => m.text).join("\n");
    expect(joined).toContain("最近 2 轮问答");
    expect(joined).toContain("重连前第1问");
    expect(joined).toContain("重连前第2答");
    bridge.stop();
  });
});
