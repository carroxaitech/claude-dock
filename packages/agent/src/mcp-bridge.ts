/**
 * 内置轻量 MCP stdio 桥接（无外部依赖，随会话启停）：
 * - 向当前会话的 Claude Code 原生暴露 `send_file` 工具；
 * - 调用时读取本地守护进程端口与密钥（local.json），请求 POST /local/file-send；
 * - 同时兼容换行分隔 JSON（MCP stdio 标准）与 Content-Length 帧格式。
 */
import type { FileSendResponse, FileSendTarget } from "./daemon/local-server";
import { formatBytes } from "./daemon/files/uploads";
import { ensureLocal } from "./identity";
import { APP_VERSION } from "./main-shared";
import { homeDir } from "./paths";

export interface McpBridgeDeps {
  home: string;
  sessionId: string;
  sendFile?: (req: { sessionId: string; paths: string[]; target: FileSendTarget; note?: string }) => Promise<FileSendResponse>;
}

const CHANNEL_NAME_ZH: Record<string, string> = {
  feishu: "飞书",
  telegram: "Telegram",
};

export const SEND_FILE_TOOL = {
  name: "send_file",
  description:
    "将本机已有或新生成的文件发送给用户。当用户让你查找某个本机文件并发给他、要求下载/查看文件、或要求将文件发送到飞书/Telegram/手机网页时，必须调用此工具发送实际文件，而不是只在回复文字里贴路径。默认 target=auto 会自动发回用户当前提问所在的端（飞书提问直发飞书，Telegram 提问直发 Telegram，手机网页提问则置顶加入网页文件列表不打扰聊天软件），同时所有成功发送的文件都会同步加入手机网页文件列表供预览和下载。",
  inputSchema: {
    type: "object",
    properties: {
      paths: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        description: "要发送的一个或多个本机文件绝对路径（请先确认文件真实存在）",
      },
      target: {
        type: "string",
        enum: ["auto", "web", "feishu", "telegram", "all"],
        description:
          "目标端。默认 auto（从哪问发回哪：飞书→飞书+网页列表，Telegram→Telegram+网页列表，网页→仅网页列表）。仅当用户明确要求跨端发送（如「发到飞书」「发到 TG」「飞书和 TG 都发」）时才显式指定。",
      },
      note: {
        type: "string",
        description: "可选的简短文件说明",
      },
    },
    required: ["paths"],
  },
} as const;

export function formatSendFileOutput(res: FileSendResponse): string {
  if (!res.results.length) return res.message || "没有可发送的文件。";
  const lines: string[] = [];
  for (const r of res.results) {
    if (!r.ok) {
      lines.push(`✗ ${r.path}：发送失败（${r.error ?? "未知错误"}）`);
      continue;
    }
    const sizeText = typeof r.size === "number" ? ` (${formatBytes(r.size)})` : "";
    const statusParts: string[] = [];
    if (r.webAdded) statusParts.push("已加入手机网页文件列表");
    for (const ch of r.channels) {
      const label = CHANNEL_NAME_ZH[ch.channel] ?? ch.channel;
      statusParts.push(ch.ok ? `已直接发送到${label}` : `${label}发送未成功（${ch.reason ?? "未知原因"}）`);
    }
    lines.push(`✓ ${r.name ?? r.path}${sizeText}：${statusParts.join("；")}\n  路径：${r.path}`);
  }
  return lines.join("\n");
}

async function defaultSendFile(home: string, req: { sessionId: string; paths: string[]; target: FileSendTarget; note?: string }): Promise<FileSendResponse> {
  const local = ensureLocal(home);
  if (!local.port) {
    return { ok: false, target: req.target, results: [], message: "后台守护进程未运行，无法发送文件" };
  }
  const r = await fetch(`http://127.0.0.1:${local.port}/local/file-send`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cd-secret": local.secret },
    body: JSON.stringify(req),
  });
  const data = (await r.json().catch(() => null)) as FileSendResponse | null;
  if (!data) return { ok: false, target: req.target, results: [], message: `守护进程返回异常（HTTP ${r.status}）` };
  return data;
}

interface JsonRpcReq {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/** 处理单条 MCP JSON-RPC 消息；通知类消息返回 null（不回复） */
export async function handleMcpMessage(msg: JsonRpcReq, deps: McpBridgeDeps): Promise<Record<string, unknown> | null> {
  const id = msg.id;
  const method = msg.method ?? "";
  if (method === "notifications/initialized" || method === "notifications/cancelled") return null;
  if (id === undefined) return null;

  if (method === "initialize") {
    const clientVer = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2024-11-05";
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: clientVer,
        capabilities: { tools: {} },
        serverInfo: { name: "claudedock", version: APP_VERSION },
      },
    };
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: [SEND_FILE_TOOL] } };
  }
  if (method === "tools/call") {
    const name = typeof msg.params?.name === "string" ? msg.params.name : "";
    if (name !== "send_file") {
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } };
    }
    const rawArgs = (msg.params?.arguments && typeof msg.params.arguments === "object"
      ? msg.params.arguments
      : {}) as Record<string, unknown>;
    const paths = Array.isArray(rawArgs.paths)
      ? rawArgs.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : (typeof rawArgs.path === "string" && rawArgs.path.trim() ? [rawArgs.path.trim()] : []);
    if (paths.length === 0) {
      return {
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: "参数错误：请提供至少一个文件路径（paths）。" }] },
      };
    }
    const rawTarget = typeof rawArgs.target === "string" ? rawArgs.target : "auto";
    const target: FileSendTarget =
      rawTarget === "web" || rawTarget === "feishu" || rawTarget === "telegram" || rawTarget === "all"
        ? rawTarget
        : "auto";
    const note = typeof rawArgs.note === "string" && rawArgs.note.trim() ? rawArgs.note.trim() : undefined;
    try {
      const sender = deps.sendFile ?? ((req) => defaultSendFile(deps.home, req));
      const res = await sender({ sessionId: deps.sessionId, paths, target, ...(note ? { note } : {}) });
      const text = formatSendFileOutput(res);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: !res.ok,
          content: [{ type: "text", text }],
        },
      };
    } catch (e) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `发送文件时发生异常：${String((e as Error).message ?? e).slice(0, 160)}` }],
        },
      };
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
}

/** 运行 stdio MCP 服务直至 stdin 关闭 */
export async function runMcpBridge(flags: Record<string, string | boolean>): Promise<number> {
  const home = typeof flags.home === "string" && flags.home.trim() ? flags.home.trim() : homeDir();
  const sessionId = typeof flags["session-id"] === "string" ? flags["session-id"].trim() : "";
  const deps: McpBridgeDeps = { home, sessionId };

  let buf = Buffer.alloc(0);
  let useContentLength = false;

  const writeMsg = (obj: Record<string, unknown>) => {
    const body = JSON.stringify(obj);
    if (useContentLength) {
      const len = Buffer.byteLength(body, "utf8");
      process.stdout.write(`Content-Length: ${len}\r\n\r\n${body}`);
    } else {
      process.stdout.write(`${body}\n`);
    }
  };

  let chain: Promise<void> = Promise.resolve();
  const dispatch = (rawJson: string) => {
    let parsed: JsonRpcReq;
    try {
      parsed = JSON.parse(rawJson) as JsonRpcReq;
    } catch {
      return;
    }
    chain = chain.then(async () => {
      const reply = await handleMcpMessage(parsed, deps);
      if (reply) writeMsg(reply);
    }).catch(() => undefined);
  };

  const drain = () => {
    while (buf.length > 0) {
      // 跳过前导空白/空行
      let start = 0;
      while (start < buf.length && (buf[start] === 0x20 || buf[start] === 0x09 || buf[start] === 0x0d || buf[start] === 0x0a)) start++;
      if (start > 0) buf = buf.subarray(start);
      if (buf.length === 0) break;

      // 兼容 Content-Length 帧格式
      if (buf.subarray(0, 15).toString("ascii").toLowerCase().startsWith("content-length:")) {
        useContentLength = true;
        const sepIdx = buf.indexOf("\r\n\r\n");
        const sepLen = sepIdx >= 0 ? 4 : 2;
        const hdrEnd = sepIdx >= 0 ? sepIdx : buf.indexOf("\n\n");
        if (hdrEnd < 0) break;
        const header = buf.subarray(0, hdrEnd).toString("ascii");
        const m = header.match(/content-length:\s*(\d+)/i);
        if (!m) { buf = buf.subarray(hdrEnd + sepLen); continue; }
        const bodyLen = Number.parseInt(m[1]!, 10);
        const total = hdrEnd + sepLen + bodyLen;
        if (buf.length < total) break;
        const body = buf.subarray(hdrEnd + sepLen, total).toString("utf8");
        buf = buf.subarray(total);
        dispatch(body);
        continue;
      }

      // 换行分隔 JSON（MCP stdio 标准）
      const nl = buf.indexOf(0x0a);
      if (nl < 0) break;
      const line = buf.subarray(0, nl).toString("utf8").trim();
      buf = buf.subarray(nl + 1);
      if (line) dispatch(line);
    }
  };

  await new Promise<void>((resolve) => {
    process.stdin.on("data", (chunk: Buffer | string) => {
      const b = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      buf = Buffer.concat([buf, b]);
      drain();
    });
    process.stdin.on("end", () => {
      // 若末尾无换行但仍有完整 JSON，尝试处理
      const tail = buf.toString("utf8").trim();
      if (tail.startsWith("{")) dispatch(tail);
      void chain.finally(() => resolve());
    });
    process.stdin.on("error", () => {
      void chain.finally(() => resolve());
    });
    process.stdin.resume();
  });
  return 0;
}
