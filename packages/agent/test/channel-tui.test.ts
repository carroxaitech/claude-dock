import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserMsg, SessionSummary } from "@claudedock/shared";
import { ChannelBridge } from "../src/daemon/channels/bridge";
import { feishuCard } from "../src/daemon/channels/feishu";
import { createBindCode, consumeBindCode } from "../src/daemon/channels/store";
import { formatTgBody, TELEGRAM_BOT_COMMANDS } from "../src/daemon/channels/telegram";
import { extractExitSummary, formatScreenSnapshot, screenReturnedToBaseline, screensDifferMeaningfully } from "../src/daemon/channels/tui";
import { ScreenModel } from "../src/session/screen-model";
import type { ChatEvent, ChatMessage, ChatTransport } from "../src/daemon/channels/types";

class FakeTransport implements ChatTransport {
  readonly name = "feishu" as const;
  readonly maxText = 3000;
  private onEvent: ((e: ChatEvent) => void) | null = null;
  sent: Array<{ id: string; chatId: string; msg: ChatMessage }> = [];
  edits: Array<{ id: string; msg: ChatMessage }> = [];
  acks: Array<{ id: string; text?: string }> = [];
  private seq = 0;

  start(onEvent: (e: ChatEvent) => void): void { this.onEvent = onEvent; }
  stop(): void { this.onEvent = null; }
  emit(e: ChatEvent): void { this.onEvent?.(e); }
  async send(chatId: string, msg: ChatMessage): Promise<string | null> {
    const id = `m${++this.seq}`;
    this.sent.push({ id, chatId, msg });
    return id;
  }
  async edit(_chatId: string, id: string, msg: ChatMessage): Promise<void> {
    this.edits.push({ id, msg });
  }
  async ackButton(callbackId: string, text?: string): Promise<void> {
    this.acks.push({ id: callbackId, text });
  }
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeSession(id = "s1"): SessionSummary {
  return {
    sessionId: id,
    title: "proj · s1",
    cwd: "D:\\proj",
    origin: "pc",
    startedAt: Date.now(),
    state: { phase: "idle", since: Date.now(), activeTools: 0 },
    pendingDecisions: 0,
    lastSeq: 0,
  };
}

function setup(initialScreen: string) {
  const home = mkdtempSync(join(tmpdir(), "cd-tui-"));
  dirs.push(home);
  const code = createBindCode(home);
  consumeBindCode(home, "feishu", code, { userId: "u1", chatId: "c1" });
  const tr = new FakeTransport();
  const toDaemon: BrowserMsg[] = [];
  let screen = initialScreen;

  const bridge = new ChannelBridge({
    home,
    transport: tr,
    deviceName: () => "PC",
    tuiPollMs: 25,
    tuiMaxWaitMs: 120,
    tuiKeyDelayMs: 25,
    tuiAutoEscDelayMs: 20,
    sendToDaemon: (_from, msg) => {
      toDaemon.push(msg);
      if (msg.type === "terminal.snapshot") {
        queueMicrotask(() => {
          bridge.deliver({
            type: "terminal.snapshot.result",
            v: 1,
            reqId: msg.reqId,
            sessionId: msg.sessionId,
            text: screen,
            cols: 120,
            rows: 36,
            altBuffer: false,
          });
        });
      }
    },
  });
  bridge.start();
  bridge.deliver({ type: "snapshot", v: 1, device: { name: "PC", workDirs: ["D:\\proj"], allowAnyDir: false }, sessions: [makeSession("s1")] });

  return {
    bridge,
    tr,
    toDaemon,
    setScreen: (s: string) => { screen = s; },
    sendText: (text: string) => tr.emit({ kind: "text", chatId: "c1", userId: "u1", text }),
    clickBtn: (msg: ChatMessage, label: string, messageId = "m1") => {
      const btn = (msg.buttons ?? []).flat().find((b) => b.text === label);
      if (!btn) throw new Error(`button not found: ${label}`);
      tr.emit({ kind: "button", chatId: "c1", userId: "u1", data: btn.data, callbackId: `cb-${label}`, messageId });
    },
  };
}

describe("tui 屏幕清洗与渲染辅助", () => {
  test("裁掉未变前缀、合并重复横线、压缩空行并保留变化区域", () => {
    const base = "Claude Code v2.1\n旧历史 1\n❯ ";
    const opened = [
      "Claude Code v2.1",
      "旧历史 1",
      "─".repeat(80),
      "─".repeat(80),
      "Select model",
      "❯ 1. yy-claude",
      "  2. yy-claude-pro",
      "",
      "",
      "",
      "Enter to confirm · Esc to cancel",
      "─".repeat(80),
      "",
    ].join("\n");
    expect(screensDifferMeaningfully(base, opened)).toBe(true);
    const out = formatScreenSnapshot(opened, { baseline: base });
    expect(out).not.toContain("Claude Code v2.1");
    expect(out).not.toContain("旧历史 1");
    expect(out).not.toContain("─".repeat(40));
    expect(out).not.toContain("\n\n\n");
    expect(out.startsWith("Select model")).toBe(true);
  });

  test("超长全屏列表（如顶部有选中指示符）不盲目切掉顶部，并自动识别 ANSI 反色高亮行", async () => {
    const longList = [
      "Resume Session",
      "Search: ",
      "❯ 1. Today Session",
      ...Array.from({ length: 50 }, (_, i) => `  ${i + 2}. Older Session ${i + 2}`),
      "Esc to cancel",
    ].join("\n");
    const out = formatScreenSnapshot(longList, { maxLines: 20 });
    expect(out).toContain("Resume Session");
    expect(out).toContain("❯ 1. Today Session");

    // 终端仅靠 ANSI 反色高亮选中行（无 ❯ 符号）时，snapshotText 自动补 ▸ 指示符
    const sm = new ScreenModel(60, 10, false);
    sm.push("Header\r\n  Item 1\r\n\x1b[7m  Item 2 Selected\x1b[0m\r\n  Item 3\r\n");
    await sm.flush();
    const snap = sm.snapshotText();
    expect(snap).toContain("▸ Item 2 Selected");
    expect(snap).not.toContain("▸ Item 1");
    sm.dispose();
  });

  test("长对话满屏后底部弹出内嵌面板导致视口上滚：自动裁掉上滚旧历史，且无基线时也不误把顶部历史 ❯ 当光标", () => {
    // 构造 6 轮带 ❯ 的多轮对话历史（超过 45 行）
    const historyTurns: string[] = [];
    for (let i = 1; i <= 6; i++) {
      historyTurns.push(`❯ 第 ${i} 轮提问`);
      historyTurns.push(`● 第 ${i} 轮回答第 1 行`);
      historyTurns.push(`  第 ${i} 轮回答第 2 行`);
      historyTurns.push(`  第 ${i} 轮回答第 3 行`);
      historyTurns.push(`  第 ${i} 轮回答第 4 行`);
      historyTurns.push(`  第 ${i} 轮回答第 5 行`);
      historyTurns.push(`✽ Baked for ${i}s · done 8:1${i} AM`);
      historyTurns.push("");
    }
    const baseline = [...historyTurns, "─".repeat(60), "❯ ", "─".repeat(60)].join("\n");

    const picker = [
      "❯ /model",
      "─".repeat(60),
      "Select model",
      "  1. Default (recommended)",
      "❯ 2. yy-claude ✔",
      "  3. yy-claude-fast",
      "  4. yy-claude-pro",
      "Enter to set as default · Esc to cancel",
    ];
    // 模拟满屏后底部弹出面板，视口整体上滚 16 行（第 0 行不再等于 baseline 第 0 行）
    const scrolledOpened = [...historyTurns.slice(16), ...picker].join("\n");

    // 1) 有基线：滚动感知 diff 应直接裁掉前面上滚的旧历史，直接露出底部面板
    const withBase = formatScreenSnapshot(scrolledOpened, { baseline });
    expect(withBase).not.toContain("第 3 轮提问");
    expect(withBase).not.toContain("第 6 轮提问");
    expect(withBase).toContain("Select model");
    expect(withBase).toContain("❯ 2. yy-claude ✔");
    expect(withBase).toContain("Enter to set as default · Esc to cancel");

    // 2) 无基线（如手动 /screen，且总行数 > maxLines）：应锚定底部活跃的 ❯，绝不误把顶部历史提问当成弹窗光标而切掉底部列表
    const fullScreenWithHistory = [...historyTurns, ...picker].join("\n");
    const manualOut = formatScreenSnapshot(fullScreenWithHistory, { maxLines: 25 });
    expect(manualOut).toContain("Select model");
    expect(manualOut).toContain("❯ 2. yy-claude ✔");
    expect(manualOut).toContain("Enter to set as default · Esc to cancel");
  });

  test("判断退出弹窗与提取结果提示行", () => {
    const base = "Welcome\n❯ ";
    const opened = "Welcome\nSelect model\n❯ 1. yy-claude\n  2. yy-claude-pro\nEnter to confirm";
    const after = "Welcome\nSet model to yy-claude-pro\n❯ ";
    expect(screenReturnedToBaseline(base, after, opened)).toBe(true);
    expect(screenReturnedToBaseline(base, opened, opened)).toBe(false);
    expect(extractExitSummary(base, after, opened)).toBe("Set model to yy-claude-pro");
  });

  test("飞书卡片 plain_text 不折叠且多按钮走 column_set 横向并排；Telegram 等宽代码块安全转义", () => {
    const card = feishuCard({
      text: "标题",
      codeBlock: "line 1\nline 2",
      buttons: [
        [{ text: "⬆", data: "1" }, { text: "⬇", data: "2" }, { text: "⬅", data: "3" }, { text: "➡", data: "4" }],
        [{ text: "单按钮", data: "5" }],
      ],
    });
    expect(card.schema).toBe("2.0");
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements[1]?.tag).toBe("hr");
    expect(elements[2]?.tag).toBe("div");
    expect((elements[2]?.text as { tag: string; content: string }).tag).toBe("plain_text");
    expect(elements[3]?.tag).toBe("hr");
    expect(elements[4]?.tag).toBe("column_set");
    expect(elements[4]?.flex_mode).toBe("none");
    expect((elements[4]?.columns as unknown[]).length).toBe(4);
    expect(elements[5]?.tag).toBe("button");

    const tg = formatTgBody({ text: "A & B", codeBlock: "1 < 2 > 0" });
    expect(tg.parse_mode).toBe("HTML");
    expect(tg.text).toBe("A &amp; B\n<pre>1 &lt; 2 &gt; 0</pre>");
  });
});

describe("ChannelBridge 通用 TUI 斜杠命令卡片", () => {
  test("任意未知斜杠命令弹出终端界面时自动生成交互卡片，支持按键原地刷新与自动收尾", async () => {
    const base = "Welcome to Claude Code\n❯ ";
    const h = setup(base);
    const opened = "Welcome to Claude Code\nFuture Panel\n❯ Option A\n  Option B\nEsc to cancel";
    const moved = "Welcome to Claude Code\nFuture Panel\n  Option A\n❯ Option B\nEsc to cancel";
    const done = "Welcome to Claude Code\nSwitched to Option B\n❯ ";

    // 模拟任意未来新增的 /future-cmd 命令（零硬编码）
    h.sendText("/future-cmd");
    await Bun.sleep(10);
    h.setScreen(opened);
    await Bun.sleep(160);

    expect(h.tr.sent.length).toBe(1);
    const card1 = h.tr.sent[0]!;
    expect(card1.msg.text).toContain("/future-cmd");
    expect(card1.msg.codeBlock).toContain("Option A");
    expect((card1.msg.buttons ?? []).flat().map((b) => b.text)).toEqual(["⬆", "⬇", "⬅", "➡", "Tab", "确认", "Esc", "刷新"]);

    // 点下箭头 → 发送 down 按键、静默应答（不弹「已发送」toast）并原地编辑同一条消息
    h.setScreen(moved);
    h.clickBtn(card1.msg, "⬇", card1.id);
    await Bun.sleep(80);
    expect(h.toDaemon.some((m) => m.type === "input.keys" && m.keys[0] === "down")).toBe(true);
    expect(h.tr.acks.at(-1)?.text).toBeUndefined();
    expect(h.tr.edits.length).toBe(1);
    expect(h.tr.edits[0]!.msg.codeBlock).toContain("❯ Option B");

    // 点确认 → 发送 enter，画面回到基线时自动收尾卡片并展示结果提示
    h.setScreen(done);
    h.clickBtn(h.tr.edits[0]!.msg, "确认", card1.id);
    await Bun.sleep(90);
    expect(h.toDaemon.some((m) => m.type === "input.keys" && m.keys[0] === "enter")).toBe(true);
    const lastEdit = h.tr.edits.at(-1)!;
    expect(lastEdit.msg.buttons).toBeUndefined();
    expect(lastEdit.msg.text).toContain("已确认并退出终端界面");
    expect(lastEdit.msg.text).toContain("Switched to Option B");
    h.bridge.stop();
  });

  test("产生正常 JSONL 命令输出或对话的斜杠命令不弹多余 TUI 卡片", async () => {
    const h = setup("Ready\n❯ ");
    h.sendText("/compact");
    await Bun.sleep(10);
    h.setScreen("Ready\nCompacting conversation...\n❯ ");
    h.bridge.deliver({
      type: "blocks",
      v: 1,
      sessionId: "s1",
      reset: false,
      blocks: [{ id: "c1", seq: 1, order: 1, ts: Date.now(), kind: "command", name: "compact", args: "", output: "Compacted 12 messages." }],
    });
    await Bun.sleep(150);

    // 只发出 command 文本，不弹 TUI 卡片
    expect(h.tr.sent.length).toBe(1);
    expect(h.tr.sent[0]!.msg.codeBlock).toBeUndefined();
    expect(h.tr.sent[0]!.msg.text).toContain("/compact");
    h.bridge.stop();
  });

  test("方案 A：TUI 打开期间发 >文字 在界面内输入并刷新；直接发普通文字自动先 Esc 关闭再正常提问", async () => {
    const base = "Ready\n❯ ";
    const opened = "Ready\nResume Session\nSearch: \n❯ sess-1\n  sess-2";
    const filtered = "Ready\nResume Session\nSearch: bug\n❯ sess-bug";
    const h = setup(base);

    h.sendText("/resume");
    await Bun.sleep(10);
    h.setScreen(opened);
    await Bun.sleep(160);
    expect(h.tr.sent.length).toBe(1);

    // >bug → 仅作为 TUI 内输入（submit: false），不发 Esc，原地刷新画面
    h.setScreen(filtered);
    h.sendText(">bug");
    await Bun.sleep(80);
    expect(h.toDaemon.some((m) => m.type === "input.text" && m.text === "bug" && m.submit === false)).toBe(true);
    expect(h.toDaemon.some((m) => m.type === "input.keys" && m.keys[0] === "esc")).toBe(false);
    expect(h.tr.edits.at(-1)?.msg.codeBlock).toContain("Search: bug");

    // 直接发普通聊天文字 → 自动先发 Esc 退出弹窗、关闭卡片，再正常 submit 聊天内容
    h.setScreen(base);
    h.sendText("帮我看看这个报错");
    await Bun.sleep(80);
    const escIdx = h.toDaemon.findIndex((m) => m.type === "input.keys" && m.keys[0] === "esc");
    const chatIdx = h.toDaemon.findIndex((m) => m.type === "input.text" && m.text === "帮我看看这个报错" && m.submit === true);
    expect(escIdx).toBeGreaterThan(-1);
    expect(chatIdx).toBeGreaterThan(escIdx);
    expect(h.tr.edits.at(-1)?.msg.text).toContain("已自动退出终端界面");
    expect(h.tr.edits.at(-1)?.msg.buttons).toBeUndefined();
    h.bridge.stop();
  });

  test("/screen 随时主动打开当前终端交互卡片，按 Esc 无变化时直接收起", async () => {
    const h = setup("Claude Code v2.1\nUsage: 42%\n❯ ");
    h.sendText("/screen");
    await Bun.sleep(50);
    expect(h.tr.sent.length).toBe(1);
    expect(h.tr.sent[0]!.msg.codeBlock).toContain("Usage: 42%");

    h.clickBtn(h.tr.sent[0]!.msg, "Esc", h.tr.sent[0]!.id);
    await Bun.sleep(80);
    expect(h.tr.edits.at(-1)?.msg.text).toContain("已退出终端界面");
    expect(h.tr.edits.at(-1)?.msg.buttons).toBeUndefined();
    h.bridge.stop();
  });

  test("进窗无新进展保持静默；/menu 展示快捷命令卡片；/list 显示与网页一致的会话短标题", async () => {
    expect(TELEGRAM_BOT_COMMANDS.map((c) => c.command)).toEqual(["list", "new", "files", "get", "screen", "esc", "menu", "close"]);

    const h = setup("Ready\n❯ ");
    // 更新会话带 topic（短标题）
    h.bridge.deliver({
      type: "session.upsert",
      v: 1,
      session: { ...makeSession("s1"), topic: "修复飞书卡片布局" },
    });

    // 无未读进展进窗：保持安静不弹提示
    h.tr.emit({ kind: "chat_entered", chatId: "c1", userId: "u1" });
    await Bun.sleep(40);
    expect(h.tr.sent.length).toBe(0);

    // 手动 /menu 展示快捷命令卡片
    h.sendText("/menu");
    await Bun.sleep(40);
    expect(h.tr.sent.length).toBe(1);
    expect((h.tr.sent[0]!.msg.buttons ?? []).flat().map((b) => b.text)).toEqual(["会话", "新建", "文件", "终端", "打断", "关闭"]);

    // 点击「会话」或发 /list：按钮显示短标题「修复飞书卡片布局（proj）」而非原始 ID
    h.clickBtn(h.tr.sent[0]!.msg, "会话", h.tr.sent[0]!.id);
    await Bun.sleep(40);
    expect(h.tr.sent.length).toBe(2);
    const listBtn = (h.tr.sent[1]!.msg.buttons ?? []).flat()[0]!.text;
    expect(listBtn).toContain("修复飞书卡片布局（proj）");
    expect(listBtn).not.toContain("s1");
    h.bridge.stop();
  });
});
