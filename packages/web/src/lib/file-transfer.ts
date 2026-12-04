/**
 * 浏览器端双向文件分片传输与目录查询（R12 / D20 / D22）：
 * - 基于现有 E2EE HubClient，下载与上传均采用 192 KiB 分片 + 窗口=2 流控；
 * - 支持进度回调、取消、ZIP 打包拉取，以及将上传文件拼装为 Claude Code 提示文本。
 */
import {
  b64uDecode, b64uEncode, FILE_LIMITS,
  type AgentMsg, type ArtifactItem, type FileEntry, type FileRoot,
} from "@claudedock/shared";
import { newReqId, type HubClient } from "./hub-client";

export interface FileRootsResponse {
  roots: FileRoot[];
  allowAnyDir: boolean;
  maxFileBytes: number;
}

export interface FileListResponse {
  path: string;
  parent: string | null;
  readOnly: boolean;
  entries: FileEntry[];
  error?: string;
}

export interface DownloadResult {
  blob: Blob;
  bytes: Uint8Array;
  name: string;
  path: string;
  size: number;
  mime: string;
  sha256: string;
}

export interface UploadResult {
  path: string;
  name: string;
  size: number;
  sha256: string;
  mime: string;
}

export interface TransferProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface UploadSourceFile {
  name: string;
  size: number;
  type?: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const TRANSFER_IDLE_TIMEOUT_MS = 45_000;

export const DEFAULT_UPLOAD_INSTRUCTION = "请查看以上上传的文件并告知你的分析或等待我进一步指示。";

export function formatFileSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function fileExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i).toLowerCase() : "";
}

export function isMarkdownFile(name: string): boolean {
  const ext = fileExt(name);
  return ext === ".md" || ext === ".markdown";
}

export function isImageFile(name: string, mime?: string): boolean {
  if (mime?.startsWith("image/")) return true;
  return [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg"].includes(fileExt(name));
}

export function isTextPreviewable(name: string, mime?: string): boolean {
  if (isMarkdownFile(name)) return true;
  if (mime && (mime.startsWith("text/") || mime.includes("json") || mime.includes("xml") || mime.includes("javascript") || mime.includes("typescript"))) return true;
  return [
    ".txt", ".log", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".csv", ".tsv",
    ".xml", ".html", ".htm", ".css", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
    ".py", ".go", ".rs", ".java", ".c", ".h", ".cpp", ".cs", ".sh", ".ps1", ".bat", ".cmd", ".sql",
  ].includes(fileExt(name));
}

export function formatUploadPromptText(files: Array<{ path: string; size?: number; mime?: string }>, caption?: string): string {
  const lines = ["[已上传文件，已保存到本机，请使用 Read 工具直接读取查看]"];
  for (const f of files) {
    const meta: string[] = [];
    if (f.mime && f.mime !== "application/octet-stream") meta.push(f.mime.split(";")[0]!);
    if (typeof f.size === "number" && f.size >= 0) meta.push(formatFileSize(f.size));
    lines.push(`- ${f.path}${meta.length ? ` (${meta.join(", ")})` : ""}`);
  }
  const note = (caption ?? "").trim() || DEFAULT_UPLOAD_INSTRUCTION;
  return `${lines.join("\n")}\n\n${note}`;
}

export function triggerBrowserDownload(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string | undefined> {
  try {
    if (!globalThis.crypto?.subtle) return undefined;
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
}

function waitOne<T extends AgentMsg["type"]>(
  client: HubClient,
  type: T,
  match: (m: Extract<AgentMsg, { type: T }>) => boolean,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Extract<AgentMsg, { type: T }>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { off(); reject(new Error("等待电脑响应超时")); }, timeoutMs);
    const off = client.onAgentMsg((m) => {
      if (m.type !== type) return;
      const typed = m as Extract<AgentMsg, { type: T }>;
      if (!match(typed)) return;
      clearTimeout(timer);
      off();
      resolve(typed);
    });
  });
}

export async function fetchFileRoots(client: HubClient, sessionId?: string): Promise<FileRootsResponse> {
  await client.waitUntilReady(10_000);
  const reqId = newReqId();
  const p = waitOne(client, "file.roots.result", (m) => m.reqId === reqId);
  const ok = await client.send({ type: "file.roots", v: 1, reqId, ...(sessionId ? { sessionId } : {}) });
  if (!ok) throw new Error("连接未就绪");
  const r = await p;
  return { roots: r.roots, allowAnyDir: r.allowAnyDir, maxFileBytes: r.maxFileBytes };
}

export async function fetchFileList(client: HubClient, path: string, sessionId?: string): Promise<FileListResponse> {
  await client.waitUntilReady(10_000);
  const reqId = newReqId();
  const p = waitOne(client, "file.list.result", (m) => m.reqId === reqId);
  const ok = await client.send({ type: "file.list", v: 1, reqId, path, ...(sessionId ? { sessionId } : {}) });
  if (!ok) throw new Error("连接未就绪");
  const r = await p;
  return { path: r.path, parent: r.parent, readOnly: r.readOnly, entries: r.entries, ...(r.error ? { error: r.error } : {}) };
}

export async function fetchFileArtifacts(client: HubClient, sessionId?: string): Promise<ArtifactItem[]> {
  await client.waitUntilReady(10_000);
  const reqId = newReqId();
  const p = waitOne(client, "file.artifacts.result", (m) => m.reqId === reqId);
  const ok = await client.send({ type: "file.artifacts", v: 1, reqId, ...(sessionId ? { sessionId } : {}) });
  if (!ok) throw new Error("连接未就绪");
  return (await p).items;
}

async function runDownload(
  client: HubClient,
  startMsg: (transferId: string, reqId: string) => Promise<boolean>,
  opts: { onProgress?: (p: TransferProgress) => void; signal?: AbortSignal } = {},
): Promise<DownloadResult> {
  const transferId = newReqId();
  const reqId = newReqId();
  return new Promise<DownloadResult>((resolve, reject) => {
    let settled = false;
    let meta: Extract<AgentMsg, { type: "file.transfer.meta" }> | null = null;
    const chunks = new Map<number, Uint8Array>();
    let loaded = 0;

    const cleanup = () => {
      clearTimeout(idleTimer);
      off();
      opts.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      void client.send({ type: "file.cancel", v: 1, transferId, reason: "user_cancel" });
      fail(new Error("已取消下载"));
    };
    let idleTimer = setTimeout(() => {
      void client.send({ type: "file.cancel", v: 1, transferId, reason: "timeout" });
      fail(new Error("下载超时"));
    }, TRANSFER_IDLE_TIMEOUT_MS);
    const bumpTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        void client.send({ type: "file.cancel", v: 1, transferId, reason: "timeout" });
        fail(new Error("下载超时"));
      }, TRANSFER_IDLE_TIMEOUT_MS);
    };

    const off = client.onAgentMsg((m) => {
      if (settled) return;
      if (m.type === "file.transfer.error" && m.transferId === transferId) {
        fail(new Error(m.message || `下载失败（${m.code}）`));
        return;
      }
      if (m.type === "file.transfer.meta" && m.transferId === transferId && m.direction === "download") {
        bumpTimer();
        meta = m;
        opts.onProgress?.({ loaded: 0, total: m.size, percent: m.size === 0 ? 100 : 0 });
        return;
      }
      if (m.type === "file.chunk" && m.transferId === transferId) {
        bumpTimer();
        try {
          const slice = b64uDecode(m.data);
          if (!chunks.has(m.seq)) {
            chunks.set(m.seq, slice);
            loaded += slice.byteLength;
          }
          const total = meta?.size ?? loaded;
          opts.onProgress?.({ loaded, total, percent: total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 100 });
          void client.send({ type: "file.chunk.ack", v: 1, transferId, seq: m.seq });
        } catch {
          void client.send({ type: "file.cancel", v: 1, transferId, reason: "bad_chunk" });
          fail(new Error("分片解码失败"));
        }
        return;
      }
      if (m.type === "file.transfer.done" && m.transferId === transferId) {
        if (!meta) { fail(new Error("缺少文件元信息")); return; }
        const total = m.size;
        const out = new Uint8Array(total);
        let offset = 0;
        for (let seq = 0; seq < meta.totalChunks; seq++) {
          const part = chunks.get(seq);
          if (!part) { fail(new Error(`缺少分片 #${seq}`)); return; }
          out.set(part, offset);
          offset += part.byteLength;
        }
        settled = true;
        cleanup();
        const mime = meta.mime || "application/octet-stream";
        const blob = new Blob([out], { type: mime });
        opts.onProgress?.({ loaded: total, total, percent: 100 });
        resolve({ blob, bytes: out, name: m.name, path: m.path, size: total, mime, sha256: m.sha256 });
      }
    });

    if (opts.signal?.aborted) { onAbort(); return; }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    void client.waitUntilReady(15_000, opts.signal).then((ready) => {
      if (settled) return;
      if (!ready) { fail(new Error(opts.signal?.aborted ? "已取消下载" : "连接未就绪")); return; }
      return startMsg(transferId, reqId).then((ok) => {
        if (!ok) fail(new Error("连接未就绪"));
      });
    }).catch((e) => fail(e instanceof Error ? e : new Error(String(e))));
  });
}

export function downloadFile(
  client: HubClient,
  path: string,
  opts: { sessionId?: string; onProgress?: (p: TransferProgress) => void; signal?: AbortSignal } = {},
): Promise<DownloadResult> {
  return runDownload(client, (transferId, reqId) => client.send({
    type: "file.download.start", v: 1, reqId, transferId, path,
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  }), opts);
}

export function downloadZip(
  client: HubClient,
  paths: string[],
  opts: { name?: string; sessionId?: string; onProgress?: (p: TransferProgress) => void; signal?: AbortSignal } = {},
): Promise<DownloadResult> {
  return runDownload(client, (transferId, reqId) => client.send({
    type: "file.download.zip", v: 1, reqId, transferId, paths,
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  }), opts);
}

export async function uploadFile(
  client: HubClient,
  file: UploadSourceFile,
  opts: { targetDir?: string; sessionId?: string; onProgress?: (p: TransferProgress) => void; signal?: AbortSignal } = {},
): Promise<UploadResult> {
  if (file.size > FILE_LIMITS.MAX_FILE_BYTES) {
    throw new Error(`文件超过上传上限（${Math.round(FILE_LIMITS.MAX_FILE_BYTES / 1048576)} MiB）`);
  }
  const ab = await file.arrayBuffer();
  const bytes = new Uint8Array(ab);
  const sha256 = await computeSha256Hex(bytes);
  const transferId = newReqId();
  const reqId = newReqId();
  const mime = file.type || "application/octet-stream";

  // 手机从系统相册/文件选择器返回时 WebSocket 可能刚恢复或正在重连，先等待就绪再发握手
  const ready = await client.waitUntilReady(15_000, opts.signal);
  if (!ready) throw new Error(opts.signal?.aborted ? "已取消上传" : "电脑连接恢复超时，请重试");

  const startPayload = {
    type: "file.upload.start" as const, v: 1 as const, reqId, transferId,
    name: file.name || "upload.bin", size: bytes.byteLength, mime,
    ...(sha256 ? { sha256 } : {}),
    ...(opts.targetDir ? { targetDir: opts.targetDir } : {}),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  };

  return new Promise<UploadResult>((resolve, reject) => {
    let settled = false;
    let metaReceived = false;
    let retriedHandshake = false;
    let metaTimer: ReturnType<typeof setTimeout> | null = null;
    let chunkSize: number = FILE_LIMITS.CHUNK_BYTES;
    let totalChunks = 0;
    let nextSeq = 0;
    let ackedBytes = 0;
    const inFlight = new Map<number, number>();

    const cleanup = () => {
      clearTimeout(idleTimer);
      if (metaTimer) { clearTimeout(metaTimer); metaTimer = null; }
      off();
      opts.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      void client.send({ type: "file.cancel", v: 1, transferId, reason: "user_cancel" });
      fail(new Error("已取消上传"));
    };
    let idleTimer = setTimeout(() => {
      void client.send({ type: "file.cancel", v: 1, transferId, reason: "timeout" });
      fail(new Error("上传超时"));
    }, TRANSFER_IDLE_TIMEOUT_MS);
    const bumpTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        void client.send({ type: "file.cancel", v: 1, transferId, reason: "timeout" });
        fail(new Error("上传超时"));
      }, TRANSFER_IDLE_TIMEOUT_MS);
    };

    const pump = () => {
      while (!settled && nextSeq < totalChunks && inFlight.size < FILE_LIMITS.WINDOW_SIZE) {
        const seq = nextSeq++;
        const offset = seq * chunkSize;
        const end = Math.min(bytes.byteLength, offset + chunkSize);
        const slice = bytes.subarray(offset, end);
        inFlight.set(seq, slice.byteLength);
        bumpTimer();
        void client.send({ type: "file.chunk", v: 1, transferId, seq, data: b64uEncode(slice) }).then((ok) => {
          if (!ok) fail(new Error("连接已断开"));
        });
      }
    };

    const off = client.onAgentMsg((m) => {
      if (settled) return;
      if (m.type === "file.transfer.error" && m.transferId === transferId) {
        fail(new Error(m.message || `上传失败（${m.code}）`));
        return;
      }
      if (m.type === "file.transfer.meta" && m.transferId === transferId && m.direction === "upload") {
        metaReceived = true;
        if (metaTimer) { clearTimeout(metaTimer); metaTimer = null; }
        bumpTimer();
        chunkSize = m.chunkSize;
        totalChunks = m.totalChunks;
        opts.onProgress?.({ loaded: 0, total: bytes.byteLength, percent: bytes.byteLength === 0 ? 100 : 0 });
        pump();
        return;
      }
      if (m.type === "file.chunk.ack" && m.transferId === transferId) {
        bumpTimer();
        const sz = inFlight.get(m.seq) ?? 0;
        inFlight.delete(m.seq);
        ackedBytes += sz;
        const total = bytes.byteLength;
        opts.onProgress?.({ loaded: ackedBytes, total, percent: total > 0 ? Math.min(100, Math.round((ackedBytes / total) * 100)) : 100 });
        pump();
        return;
      }
      if (m.type === "file.transfer.done" && m.transferId === transferId) {
        settled = true;
        cleanup();
        opts.onProgress?.({ loaded: m.size, total: m.size, percent: 100 });
        resolve({ path: m.path, name: m.name, size: m.size, sha256: m.sha256, mime });
      }
    });

    if (opts.signal?.aborted) { onAbort(); return; }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const sendStart = () => {
      void client.send(startPayload).then((ok) => {
        if (!ok && !settled) {
          if (!retriedHandshake) {
            retriedHandshake = true;
            client.forceReconnect();
            void client.waitUntilReady(12_000, opts.signal).then((r) => {
              if (settled) return;
              if (!r) fail(new Error("连接未就绪"));
              else sendStart();
            });
            return;
          }
          fail(new Error("连接未就绪"));
          return;
        }
        // 假死连接兜底：6 秒内未收到 PC 回执 file.transfer.meta，自动强制重连并重试一次
        if (!retriedHandshake && !metaReceived && !settled) {
          metaTimer = setTimeout(() => {
            if (settled || metaReceived || retriedHandshake) return;
            retriedHandshake = true;
            client.forceReconnect();
            void client.waitUntilReady(12_000, opts.signal).then((r) => {
              if (settled || metaReceived) return;
              if (!r) fail(new Error("连接中断，上传未收到电脑响应"));
              else sendStart();
            });
          }, 6000);
        }
      }).catch((e) => fail(e instanceof Error ? e : new Error(String(e))));
    };
    sendStart();
  });
}
