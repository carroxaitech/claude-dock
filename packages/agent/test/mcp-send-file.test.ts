import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChatEvent, ChatMessage, ChatTransport } from "../src/daemon/channels/types";
import { saveChannelsState } from "../src/daemon/channels/store";
import { startDaemon, type DaemonHandle } from "../src/daemon/daemon";
import { ensureLocal } from "../src/identity";
import { formatSendFileOutput, handleMcpMessage } from "../src/mcp-bridge";
import { createSessionMcpConfig, removeSessionRun } from "../src/session/plugin";
import { formatTool } from "../src/session/tool-format";
import { cleanupDir, tmpDir } from "./util";

const dirs: string[] = [];
const daemons: DaemonHandle[] = [];
afterAll(async () => {
  for (const d of daemons) if (!d.alreadyRunning) d.stop();
  await Bun.sleep(150);
  dirs.forEach(cleanupDir);
});

class MockImTransport implements ChatTransport {
  readonly name: "feishu" | "telegram";
  readonly maxText = 3000;
  readonly maxSendFileBytes: number;
  readonly maxRecvFileBytes = 50 * 1024 * 1024;
  sentFiles: Array<{ chatId: string; filePath: string; name?: string; caption?: string }> = [];
  sentMsgs: Array<{ chatId: string; text: string }> = [];
  private seq = 0;

  constructor(name: "feishu" | "telegram", maxSendFileBytes = 30 * 1024 * 1024) {
    this.name = name;
    this.maxSendFileBytes = maxSendFileBytes;
  }
  start(_onEvent: (e: ChatEvent) => void): void { /* no-op */ }
  stop(): void { /* no-op */ }
  async send(chatId: string, m: ChatMessage): Promise<string | null> {
    this.sentMsgs.push({ chatId, text: m.text });
    return `msg-${++this.seq}`;
  }
  async edit(): Promise<void> { /* no-op */ }
  async ackButton(): Promise<void> { /* no-op */ }
  async sendFile(chatId: string, filePath: string, opts?: { name?: string; caption?: string }): Promise<string | null> {
    this.sentFiles.push({ chatId, filePath, ...(opts?.name ? { name: opts.name } : {}), ...(opts?.caption ? { caption: opts.caption } : {}) });
    return `file-${++this.seq}`;
  }
}

test("mcp-bridge：initialize / tools/list / send_file 调用与结果格式化", async () => {
  const init = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }, { home: ".", sessionId: "s1" });
  expect((init?.result as Record<string, unknown>)?.protocolVersion).toBe("2024-11-05");

  const list = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { home: ".", sessionId: "s1" });
  const tools = ((list?.result as Record<string, unknown>)?.tools ?? []) as Array<{ name: string }>;
  expect(tools.map((t) => t.name)).toEqual(["send_file"]);

  const calls: Array<{ sessionId: string; paths: string[]; target: string; note?: string }> = [];
  const res = await handleMcpMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "send_file", arguments: { paths: ["D:\\docs\\report.pdf"], note: "最新报价" } } },
    {
      home: ".",
      sessionId: "s1",
      sendFile: async (req) => {
        calls.push(req);
        return {
          ok: true,
          source: "feishu",
          target: req.target,
          results: [{ path: "D:\\docs\\report.pdf", ok: true, name: "report.pdf", size: 2048, webAdded: true, channels: [{ channel: "feishu", ok: true }] }],
        };
      },
    },
  );
  expect(calls).toEqual([{ sessionId: "s1", paths: ["D:\\docs\\report.pdf"], target: "auto", note: "最新报价" }]);
  const content = (((res?.result as Record<string, unknown>)?.content ?? []) as Array<{ text: string }>)[0]?.text ?? "";
  expect(content).toContain("report.pdf");
  expect(content).toContain("已加入手机网页文件列表");
  expect(content).toContain("已直接发送到飞书");

  expect(formatSendFileOutput({ ok: false, target: "auto", results: [], message: "守护进程未运行" })).toContain("守护进程未运行");
});

test("mcp-bridge 子进程 stdio（换行 JSON 与 Content-Length 双向兼容）", async () => {
  const main = join(import.meta.dir, "..", "src", "main.ts");
  const req1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  const req2 = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });

  // 1. 换行分隔 JSON
  const p1 = Bun.spawn([process.execPath, main, "mcp-bridge", "--session-id", "sid-1"], {
    stdin: new TextEncoder().encode(`${req1}\n${req2}\n`),
    stdout: "pipe",
    stderr: "pipe",
  });
  const out1 = await new Response(p1.stdout).text();
  expect(await p1.exited).toBe(0);
  const lines = out1.trim().split(/\r?\n/).map((l) => JSON.parse(l) as { id: number; result?: { tools?: Array<{ name: string }> } });
  expect(lines.map((l) => l.id)).toEqual([1, 2]);
  expect(lines[1]?.result?.tools?.[0]?.name).toBe("send_file");

  // 2. Content-Length 帧格式
  const frame = (s: string) => `Content-Length: ${Buffer.byteLength(s, "utf8")}\r\n\r\n${s}`;
  const p2 = Bun.spawn([process.execPath, main, "mcp-bridge", "--session-id", "sid-2"], {
    stdin: new TextEncoder().encode(frame(req1) + frame(req2)),
    stdout: "pipe",
    stderr: "pipe",
  });
  const out2 = await new Response(p2.stdout).text();
  expect(await p2.exited).toBe(0);
  expect(out2).toContain("Content-Length:");
  expect(out2).toContain("send_file");
});

test("createSessionMcpConfig 写入临时 mcp.json 并在会话结束时随 run 目录清理；formatTool 友好显示 send_file", () => {
  const home = tmpDir("mcp-cfg");
  dirs.push(home);
  const mcpPath = createSessionMcpConfig({ sessionId: "s-mcp-1", home, selfCmd: ["C:\\app\\yy-agent.exe"] });
  expect(existsSync(mcpPath)).toBe(true);
  const parsed = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers: { claudedock: { command: string; args: string[] } } };
  expect(parsed.mcpServers.claudedock.command).toBe("C:\\app\\yy-agent.exe");
  expect(parsed.mcpServers.claudedock.args).toEqual(["mcp-bridge", "--session-id", "s-mcp-1", "--home", home]);
  removeSessionRun("s-mcp-1", home);
  expect(existsSync(mcpPath)).toBe(false);

  const fmt1 = formatTool("mcp__claudedock__send_file", { paths: ["D:\\docs\\2026报价单.xlsx"] });
  expect(fmt1.category).toBe("file");
  expect(fmt1.title).toBe("发送文件：2026报价单.xlsx");
  const fmt2 = formatTool("mcp__claudedock__send_file", { paths: ["D:\\a.pdf", "D:\\b.png"] });
  expect(fmt2.title).toBe("发送 2 个文件：a.pdf 等");
});

test("守护进程 POST /local/file-send：按会话来源智能路由（飞书/TG/网页）+ 跨目录放行 + 置顶排序 + 敏感文件拦截", async () => {
  const home = tmpDir("file-send-home");
  const workDir = tmpDir("file-send-work");
  const externalDir = tmpDir("file-send-ext");
  dirs.push(home, workDir, externalDir);

  // 外部目录中的旧文件（模拟用户忘记路径的 30 天前历史文件）
  const oldPdf = join(externalDir, "报价单-2026.pdf");
  writeFileSync(oldPdf, "PDF-DATA-12345", "utf8");
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86400 * 1000);
  utimesSync(oldPdf, thirtyDaysAgo, thirtyDaysAgo);

  const cfgPath = join(home, "config.json");
  writeFileSync(cfgPath, JSON.stringify({
    hubUrl: "ws://127.0.0.1:9/agent",
    deviceToken: "x".repeat(24),
    deviceName: "send-test-pc",
    workDirs: [workDir],
    allowAnyDir: false,
    launcher: "test-inline",
    e2e: false,
    channels: {
      feishu: { enabled: true, appId: "cli_test123456", appSecret: "secret-feishu-0123456789" },
      telegram: { enabled: true, botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ" },
    },
  }), "utf8");
  saveChannelsState(home, {
    bindings: {
      feishu: { chatId: "oc_chat_1", userId: "ou_user_1", boundAt: Date.now() },
      telegram: { chatId: "998877", userId: "998877", boundAt: Date.now() },
    },
  });

  const transports = new Map<string, MockImTransport>();
  const d = await startDaemon({
    home,
    channelTransportFactory: (name) => {
      const t = new MockImTransport(name);
      transports.set(name, t);
      return t;
    },
  });
  expect(d.alreadyRunning).toBe(false);
  if (d.alreadyRunning) return;
  daemons.push(d);

  const feishu = transports.get("feishu")!;
  const telegram = transports.get("telegram")!;
  const local = ensureLocal(home);
  const sid = "sess-send-1";
  // 注册一个假会话到 registry，用于来源追踪
  const sentToHost: string[] = [];
  d.registry.handleHostMessage({ send: (s) => sentToHost.push(s) }, {
    t: "host.hello", sessionId: sid, cwd: workDir, origin: "phone", hostPid: process.pid, startedAt: Date.now(),
  });

  const postSend = async (body: Record<string, unknown>) => {
    const r = await fetch(`http://127.0.0.1:${local.port}/local/file-send`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cd-secret": local.secret },
      body: JSON.stringify(body),
    });
    return r.json() as Promise<{ ok: boolean; source?: string; target: string; results: Array<{ ok: boolean; webAdded: boolean; error?: string; channels: Array<{ channel: string; ok: boolean }> }> }>;
  };

  // 1. 最近提问来自飞书 + target=auto → 仅发飞书（不发 TG）+ 加入网页文件列表且自动放行外部路径下载
  await d.registry.handleBrowserMsg("im:feishu", { type: "input.text", v: 1, reqId: "r1", sessionId: sid, text: "把报价单发给我" });
  const r1 = await postSend({ sessionId: sid, paths: [oldPdf] });
  expect(r1.ok).toBe(true);
  expect(r1.source).toBe("feishu");
  expect(r1.results[0]?.webAdded).toBe(true);
  expect(r1.results[0]?.channels).toEqual([{ channel: "feishu", ok: true }]);
  expect(feishu.sentFiles).toHaveLength(1);
  expect(telegram.sentFiles).toHaveLength(0);
  // 置顶在文件列表中，且即使在 externalDir 也已被放行读取
  const arts = d.files.listArtifacts(sid);
  expect(arts[0]?.name).toBe("报价单-2026.pdf");
  expect(arts[0]?.toolName).toBe("send_file");
  expect(d.files.resolveReadableFile(oldPdf).ok).toBe(true);

  // 2. 最近提问来自 Telegram + target=auto → 仅发 TG（不发飞书）
  await d.registry.handleBrowserMsg("im:telegram", { type: "input.text", v: 1, reqId: "r2", sessionId: sid, text: "发给我" });
  const r2 = await postSend({ sessionId: sid, paths: [oldPdf] });
  expect(r2.source).toBe("telegram");
  expect(r2.results[0]?.channels).toEqual([{ channel: "telegram", ok: true }]);
  expect(feishu.sentFiles).toHaveLength(1);
  expect(telegram.sentFiles).toHaveLength(1);

  // 3. 最近提问来自手机网页 + target=auto → 不打扰飞书/TG，仅加入网页文件列表
  await d.registry.handleBrowserMsg("web-browser-1", { type: "input.text", v: 1, reqId: "r3", sessionId: sid, text: "在网页给我看看" });
  const r3 = await postSend({ sessionId: sid, paths: [oldPdf] });
  expect(r3.source).toBe("web");
  expect(r3.results[0]?.webAdded).toBe(true);
  expect(r3.results[0]?.channels).toEqual([]);
  expect(feishu.sentFiles).toHaveLength(1);
  expect(telegram.sentFiles).toHaveLength(1);

  // 4. 在网页明确指定 target=feishu → 跨端发到飞书 + 加入网页列表
  const r4 = await postSend({ sessionId: sid, paths: [oldPdf], target: "feishu" });
  expect(r4.results[0]?.channels).toEqual([{ channel: "feishu", ok: true }]);
  expect(feishu.sentFiles).toHaveLength(2);

  // 5. 安全拦截：禁止发送自身 config.json 与用户敏感目录文件
  const rBlock = await postSend({ sessionId: sid, paths: [cfgPath, join(homedir(), ".ssh", "id_rsa")], target: "all" });
  expect(rBlock.ok).toBe(false);
  expect(rBlock.results[0]?.ok).toBe(false);
  expect(rBlock.results[0]?.error).toContain("禁止发送");
  expect(feishu.sentFiles).toHaveLength(2);
  expect(telegram.sentFiles).toHaveLength(1);
});
