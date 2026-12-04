/**
 * 守护进程统一文件服务（R12 / D20 / D21 / D22）：
 * - 统一管理文件根目录、目录浏览、跨会话产物清单（含已结束会话的近期产物缓存）；
 * - 实现基于 E2EE WebSocket 的 192 KiB 分片 + 滑动窗口（窗口=2）双向传输；
 * - 下载：支持单文件流式读取与 fflate 多文件/目录 ZIP 打包下载；
 * - 上传：先写临时 .part 文件，校验 SHA-256 与总字节数后原子改名落盘；默认存入 state/uploads/<YYYYMMDD>/；
 * - 同时向 Telegram / 飞书聊天通道暴露本机同步/异步读写辅助接口，复用同一份路径安全策略。
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import {
  b64uDecode, b64uEncode, FILE_LIMITS,
  type AgentMsg, type ArtifactItem, type ArtifactScope, type BrowserMsg, type FileEntry, type FileRoot, type SessionSummary,
} from "@claudedock/shared";
import { normalizeLinkedDirs, type DockConfig } from "../../config";
import { log } from "../../log";
import { uploadsDir } from "../../paths";
import { fileExt, guessMime } from "./mime";
import { buildFileRoots, checkReadAccess, checkWriteAccess, isHardBlocked, isSameOrInside, isSensitiveCredentialPath, resolveSafeRealPath, type PolicyContext } from "./policy";
import { allocateInboxPath, allocateTargetPath, cleanupOldUploads, sanitizeFileName } from "./uploads";
import { buildZipArchive } from "./zip";

export interface FileServiceOptions {
  home: string;
  getConfig: () => DockConfig;
  getSessions: () => SessionSummary[];
  sendToBrowser: (to: string, msg: AgentMsg) => void | Promise<void>;
  transferTimeoutMs?: number;
}

interface DownloadState {
  transferId: string;
  browser: string;
  name: string;
  path: string;
  mime: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  sha256: string;
  /** 内存缓冲（ZIP 打包）或磁盘文件句柄（普通单文件） */
  buffer?: Uint8Array;
  fd?: number;
  nextSeq: number;
  inFlight: Set<number>;
  ackedCount: number;
  lastActiveAt: number;
  closed: boolean;
}

interface UploadState {
  transferId: string;
  browser: string;
  name: string;
  finalPath: string;
  partPath: string;
  fd: number;
  expectedSize: number;
  expectedSha256?: string;
  chunkSize: number;
  totalChunks: number;
  nextSeq: number;
  receivedBytes: number;
  hash: ReturnType<typeof createHash>;
  lastActiveAt: number;
  closed: boolean;
}

function normKey(p: string): string {
  const n = normalize(resolve(p)).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n.toLowerCase() : n;
}

function computeFileSha256(filePath: string): string {
  const hash = createHash("sha256");
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let pos = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
      pos += n;
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function sha256Bytes(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export class FileService {
  private opts: FileServiceOptions;
  /** 每个会话的产物表（sessionId -> normPath -> ArtifactItem） */
  private artifactsBySession = new Map<string, Map<string, ArtifactItem>>();
  /** 通过 send_file 主动发送的共享文件表（独立于 host.artifacts reset，且按 sharedAt 置顶排序） */
  private sharedBySession = new Map<string, Map<string, { item: ArtifactItem; sharedAt: number }>>();
  /** 已结束会话的顺序队列（最多保留最近 20 个已结束会话的产物，便于窗口关闭后补拉） */
  private endedOrder: string[] = [];
  private downloads = new Map<string, DownloadState>();
  private uploads = new Map<string, UploadState>();
  private gcTimer: ReturnType<typeof setInterval>;

  constructor(opts: FileServiceOptions) {
    this.opts = opts;
    try {
      mkdirSync(uploadsDir(opts.home), { recursive: true });
      cleanupOldUploads(opts.home, opts.getConfig().uploadRetentionDays ?? 30);
    } catch { /* ignore */ }
    this.gcTimer = setInterval(() => this.sweepStaleTransfers(), 10_000);
    (this.gcTimer as unknown as { unref?: () => void }).unref?.();
  }

  dispose(): void {
    clearInterval(this.gcTimer);
    for (const d of [...this.downloads.values()]) this.closeDownload(d);
    for (const u of [...this.uploads.values()]) this.abortUpload(u);
    this.downloads.clear();
    this.uploads.clear();
  }

  private maxFileBytes(): number {
    return Math.min(FILE_LIMITS.MAX_FILE_BYTES, this.opts.getConfig().fileMaxBytes || FILE_LIMITS.MAX_FILE_BYTES);
  }

  private policyCtx(): PolicyContext {
    const sessions = this.opts.getSessions();
    const artifactFiles: string[] = [];
    const artifactDirs = new Set<string>();
    for (const m of this.artifactsBySession.values()) {
      for (const item of m.values()) {
        artifactFiles.push(item.path);
        artifactDirs.add(item.dir);
      }
    }
    for (const m of this.sharedBySession.values()) {
      for (const { item } of m.values()) {
        artifactFiles.push(item.path);
        artifactDirs.add(item.dir);
      }
    }
    return {
      home: this.opts.home,
      config: this.opts.getConfig(),
      sessionCwds: sessions.map((s) => s.cwd),
      artifactFiles,
      artifactDirs: [...artifactDirs],
    };
  }

  /** 会话宿主上报增量或全量产物 */
  ingestArtifacts(sessionId: string, items: ArtifactItem[], reset: boolean): void {
    let map = this.artifactsBySession.get(sessionId);
    if (!map || reset) {
      map = new Map();
      this.artifactsBySession.set(sessionId, map);
    }
    for (const item of items) {
      map.set(normKey(item.path), { ...item, sessionId });
    }
    this.endedOrder = this.endedOrder.filter((id) => id !== sessionId);
  }

  private classifySharedScope(absPath: string, cwd?: string): { scope: ArtifactScope; dirLabel: string } {
    const dir = dirname(absPath);
    const upRoot = resolveSafeRealPath(uploadsDir(this.opts.home)) ?? normalize(resolve(this.opts.home, "state", "uploads"));
    if (isSameOrInside(absPath, upRoot)) return { scope: "uploads", dirLabel: "上传收件箱" };
    if (cwd) {
      const cwdReal = resolveSafeRealPath(cwd) ?? normalize(resolve(cwd));
      if (isSameOrInside(absPath, cwdReal)) {
        const relDir = relative(cwdReal, dir);
        return { scope: "cwd", dirLabel: relDir ? `./${relDir.replace(/\\/g, "/")}` : "项目根目录" };
      }
    }
    for (const ld of normalizeLinkedDirs(this.opts.getConfig().linkedDirs)) {
      const ldReal = resolveSafeRealPath(ld.path) ?? normalize(resolve(ld.path));
      if (isSameOrInside(absPath, ldReal)) {
        const relDir = relative(ldReal, dir);
        const rootName = ld.label || basename(ldReal) || ldReal;
        return { scope: "linked", dirLabel: relDir ? `${rootName}/${relDir.replace(/\\/g, "/")}` : rootName };
      }
    }
    return { scope: "external", dirLabel: basename(dir) || dir };
  }

  /** Agent 通过 send_file 主动发送本机文件：校验安全边界、置顶登记进文件列表并实时推送给网页端 */
  registerSharedFile(sessionId: string, rawPath: string, opts?: { sessionTitle?: string; cwd?: string }):
    | { ok: true; item: ArtifactItem }
    | { ok: false; code: string; message: string } {
    const trimmed = rawPath.trim().replace(/^["'`]+|["'`]+$/g, "");
    if (!trimmed) return { ok: false, code: "bad_path", message: "文件路径为空" };
    const abs = isAbsolute(trimmed) ? trimmed : (opts?.cwd ? resolve(opts.cwd, trimmed) : resolve(trimmed));
    const resolved = resolveSafeRealPath(abs);
    if (!resolved) return { ok: false, code: "bad_path", message: "路径无效或不被允许" };
    if (isHardBlocked(resolved, this.opts.home) || isSensitiveCredentialPath(resolved)) {
      return { ok: false, code: "blocked", message: "禁止发送含密钥或凭据的敏感文件" };
    }
    if (!existsSync(resolved)) return { ok: false, code: "not_found", message: `文件不存在：${resolved}` };
    let st;
    try { st = statSync(resolved); } catch { return { ok: false, code: "not_found", message: `无法读取文件：${resolved}` }; }
    if (!st.isFile()) return { ok: false, code: "not_file", message: "目标路径是目录而非文件" };
    if (st.size > this.maxFileBytes()) {
      return { ok: false, code: "too_large", message: `文件超过 ${Math.round(this.maxFileBytes() / 1048576)} MiB 上限` };
    }
    const sid = sessionId || "shared";
    const now = Date.now();
    const { scope, dirLabel } = this.classifySharedScope(resolved, opts?.cwd);
    const item: ArtifactItem = {
      path: resolved,
      name: basename(resolved),
      dir: dirname(resolved),
      dirLabel,
      ext: extname(resolved).toLowerCase(),
      size: st.size,
      mtime: Math.max(st.mtimeMs, now),
      action: "created",
      scope,
      toolName: "send_file",
      sessionId: sid,
      ...(opts?.sessionTitle ? { sessionTitle: opts.sessionTitle } : {}),
      exists: true,
    };
    let map = this.sharedBySession.get(sid);
    if (!map) {
      map = new Map();
      this.sharedBySession.set(sid, map);
    }
    map.set(normKey(resolved), { item, sharedAt: now });
    this.endedOrder = this.endedOrder.filter((id) => id !== sid);
    // 实时通知在线网页端更新「文件」列表与顶栏计数
    void this.opts.sendToBrowser("*", { type: "artifacts", v: 1, sessionId: sid, reset: false, items: [item] });
    return { ok: true, item };
  }

  /** 会话结束后保留其产物清单（最多保留最近 20 个已结束会话） */
  noteSessionEnded(sessionId: string): void {
    const map = this.artifactsBySession.get(sessionId);
    const shared = this.sharedBySession.get(sessionId);
    if ((!map || map.size === 0) && (!shared || shared.size === 0)) {
      this.artifactsBySession.delete(sessionId);
      this.sharedBySession.delete(sessionId);
      return;
    }
    this.endedOrder = this.endedOrder.filter((id) => id !== sessionId);
    this.endedOrder.push(sessionId);
    while (this.endedOrder.length > 20) {
      const oldest = this.endedOrder.shift();
      if (oldest) {
        this.artifactsBySession.delete(oldest);
        this.sharedBySession.delete(oldest);
      }
    }
  }

  /** 列出指定会话或全部近期会话的产物（刷新存在性与最新大小；主动发送的文件按发送时间置顶） */
  listArtifacts(sessionId?: string): ArtifactItem[] {
    const merged = new Map<string, ArtifactItem>();
    const sources = sessionId
      ? (this.artifactsBySession.has(sessionId) ? [this.artifactsBySession.get(sessionId)!] : [])
      : [...this.artifactsBySession.values()];
    for (const map of sources) {
      for (const [k, item] of map.entries()) {
        let updated = item;
        try {
          const st = statSync(item.path);
          updated = st.isFile() ? { ...item, size: st.size, mtime: st.mtimeMs, exists: true } : { ...item, exists: false };
        } catch {
          updated = { ...item, exists: false };
        }
        const prev = merged.get(k);
        if (!prev || updated.mtime >= prev.mtime) merged.set(k, updated);
      }
    }
    const sharedSources = sessionId
      ? (this.sharedBySession.has(sessionId) ? [this.sharedBySession.get(sessionId)!] : [])
      : [...this.sharedBySession.values()];
    for (const map of sharedSources) {
      for (const [k, { item, sharedAt }] of map.entries()) {
        let updated = item;
        try {
          const st = statSync(item.path);
          updated = st.isFile()
            ? { ...item, size: st.size, mtime: Math.max(st.mtimeMs, sharedAt), exists: true }
            : { ...item, exists: false };
        } catch {
          updated = { ...item, exists: false };
        }
        const prev = merged.get(k);
        if (!prev || updated.mtime >= prev.mtime || prev.toolName !== "send_file") merged.set(k, updated);
      }
    }
    return [...merged.values()].sort((a, b) => b.mtime - a.mtime);
  }

  /** 构建当前可见文件根目录分组 */
  listRoots(sessionId?: string): { roots: FileRoot[]; allowAnyDir: boolean; maxFileBytes: number } {
    const cfg = this.opts.getConfig();
    const sessions = this.opts.getSessions();
    const cur = sessionId ? sessions.find((s) => s.sessionId === sessionId) : undefined;
    const artifactDirs: Array<{ dir: string; label: string; sessionId?: string }> = [];
    for (const a of this.listArtifacts(sessionId)) {
      if (a.scope === "external" && a.exists) {
        artifactDirs.push({ dir: a.dir, label: a.dirLabel, ...(a.sessionId ? { sessionId: a.sessionId } : {}) });
      }
    }
    const roots = buildFileRoots({
      home: this.opts.home,
      config: cfg,
      ...(cur ? { currentSession: { sessionId: cur.sessionId, cwd: cur.cwd, title: cur.title } } : {}),
      artifactDirs,
    });
    return { roots, allowAnyDir: cfg.allowAnyDir, maxFileBytes: this.maxFileBytes() };
  }

  /** 列出单个目录内容（经统一安全策略校验） */
  listDir(rawPath: string): { path: string; parent: string | null; readOnly: boolean; entries: FileEntry[]; error?: string } {
    const ctx = this.policyCtx();
    const check = checkReadAccess(rawPath, ctx);
    if (!check.ok || !check.resolved) {
      return { path: rawPath, parent: null, readOnly: true, entries: [], error: check.message ?? "无权访问该目录" };
    }
    // 上传收件箱若尚不存在则自动创建
    if (normKey(check.resolved) === normKey(uploadsDir(this.opts.home)) && !existsSync(check.resolved)) {
      try { mkdirSync(check.resolved, { recursive: true }); } catch { /* ignore */ }
    }
    let st;
    try { st = statSync(check.resolved); } catch {
      return { path: check.resolved, parent: null, readOnly: true, entries: [], error: "目录不存在" };
    }
    if (!st.isDirectory()) {
      return { path: check.resolved, parent: null, readOnly: true, entries: [], error: "目标不是文件夹" };
    }
    const parentCandidate = dirname(check.resolved);
    const parentAllowed = parentCandidate !== check.resolved && checkReadAccess(parentCandidate, ctx).ok ? parentCandidate : null;

    const entries: FileEntry[] = [];
    try {
      for (const ent of readdirSync(check.resolved, { withFileTypes: true })) {
        const child = join(check.resolved, ent.name);
        if (isHardBlocked(child, this.opts.home)) continue;
        // 避免把禁止进入的子项暴露给前端
        if (!checkReadAccess(child, ctx).ok) continue;
        try {
          const cst = statSync(child);
          const isDir = cst.isDirectory();
          if (!isDir && !cst.isFile()) continue;
          const ext = isDir ? undefined : fileExt(ent.name);
          entries.push({
            name: ent.name,
            path: child,
            isDir,
            size: isDir ? 0 : cst.size,
            mtime: cst.mtimeMs,
            ...(ext ? { ext, mime: guessMime(ent.name) } : {}),
          });
        } catch { /* 跳过无权限单个条目 */ }
      }
    } catch (e) {
      return { path: check.resolved, parent: parentAllowed, readOnly: check.readOnly !== false, entries: [], error: `读取目录失败：${String((e as Error).message ?? e).slice(0, 120)}` };
    }

    entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : b.mtime - a.mtime || a.name.localeCompare(b.name)));
    return { path: check.resolved, parent: parentAllowed, readOnly: check.readOnly === true, entries };
  }

  /** 供聊天软件（Telegram / 飞书）校验并获取本机可读取文件信息 */
  resolveReadableFile(rawPath: string): { ok: true; path: string; name: string; size: number; mime: string } | { ok: false; code: string; message: string } {
    const check = checkReadAccess(rawPath, this.policyCtx());
    if (!check.ok || !check.resolved) return { ok: false, code: check.code ?? "forbidden", message: check.message ?? "无权读取文件" };
    let st;
    try { st = statSync(check.resolved); } catch { return { ok: false, code: "not_found", message: "文件不存在" }; }
    if (!st.isFile()) return { ok: false, code: "not_file", message: "目标不是普通文件" };
    if (st.size > this.maxFileBytes()) {
      return { ok: false, code: "too_large", message: `文件超过大小上限（${Math.round(this.maxFileBytes() / 1048576)} MiB）` };
    }
    return { ok: true, path: check.resolved, name: basename(check.resolved), size: st.size, mime: guessMime(check.resolved) };
  }

  /** 供聊天软件将下载到的字节流保存到 state/uploads/<YYYYMMDD>/ */
  saveToUploadInbox(rawName: string, data: Uint8Array, mime?: string): { ok: true; path: string; name: string; size: number; mime: string } | { ok: false; code: string; message: string } {
    if (data.byteLength > this.maxFileBytes()) {
      return { ok: false, code: "too_large", message: `文件超过大小上限（${Math.round(this.maxFileBytes() / 1048576)} MiB）` };
    }
    const target = allocateInboxPath(this.opts.home, rawName);
    writeFileSync(target, data);
    return { ok: true, path: target, name: basename(target), size: data.byteLength, mime: mime || guessMime(target) };
  }

  /** 判断一条 BrowserMsg 是否归 FileService 处理 */
  isFileMsg(msg: BrowserMsg): boolean {
    return msg.type.startsWith("file.");
  }

  /** 处理来自浏览器（PWA）的所有 file.* 消息 */
  async handleBrowserMsg(from: string, msg: BrowserMsg): Promise<boolean> {
    if (!this.isFileMsg(msg)) return false;
    switch (msg.type) {
      case "file.roots": {
        const res = this.listRoots(msg.sessionId);
        await this.opts.sendToBrowser(from, { type: "file.roots.result", v: 1, reqId: msg.reqId, ...res });
        return true;
      }
      case "file.list": {
        const res = this.listDir(msg.path);
        await this.opts.sendToBrowser(from, { type: "file.list.result", v: 1, reqId: msg.reqId, ...res });
        return true;
      }
      case "file.artifacts": {
        const items = this.listArtifacts(msg.sessionId);
        await this.opts.sendToBrowser(from, { type: "file.artifacts.result", v: 1, reqId: msg.reqId, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), items });
        return true;
      }
      case "file.download.start": {
        await this.startDownloadFile(from, msg);
        return true;
      }
      case "file.download.zip": {
        await this.startDownloadZip(from, msg);
        return true;
      }
      case "file.upload.start": {
        await this.startUpload(from, msg);
        return true;
      }
      case "file.chunk": {
        await this.handleUploadChunk(from, msg);
        return true;
      }
      case "file.chunk.ack": {
        await this.handleDownloadAck(from, msg);
        return true;
      }
      case "file.cancel": {
        this.handleCancel(from, msg.transferId);
        return true;
      }
      default:
        return false;
    }
  }

  // ---------------- 下载（PC -> 浏览器，192 KiB 分片 + 窗口=2） ----------------

  private async startDownloadFile(from: string, msg: Extract<BrowserMsg, { type: "file.download.start" }>): Promise<void> {
    const resolved = this.resolveReadableFile(msg.path);
    if (!resolved.ok) {
      await this.opts.sendToBrowser(from, { type: "file.transfer.error", v: 1, reqId: msg.reqId, transferId: msg.transferId, code: resolved.code, message: resolved.message });
      return;
    }
    try {
      const sha256 = computeFileSha256(resolved.path);
      const fd = openSync(resolved.path, "r");
      const chunkSize = FILE_LIMITS.CHUNK_BYTES;
      const totalChunks = resolved.size === 0 ? 0 : Math.ceil(resolved.size / chunkSize);
      const st: DownloadState = {
        transferId: msg.transferId, browser: from, name: resolved.name, path: resolved.path,
        mime: resolved.mime, size: resolved.size, chunkSize, totalChunks, sha256,
        fd, nextSeq: 0, inFlight: new Set(), ackedCount: 0, lastActiveAt: Date.now(), closed: false,
      };
      this.downloads.set(msg.transferId, st);
      await this.opts.sendToBrowser(from, {
        type: "file.transfer.meta", v: 1, reqId: msg.reqId, transferId: msg.transferId, direction: "download",
        name: st.name, path: st.path, size: st.size, mime: st.mime, chunkSize, totalChunks, sha256,
      });
      if (totalChunks === 0) {
        await this.finishDownload(st);
      } else {
        await this.pumpDownload(st);
      }
    } catch (e) {
      await this.opts.sendToBrowser(from, { type: "file.transfer.error", v: 1, reqId: msg.reqId, transferId: msg.transferId, code: "read_error", message: String((e as Error).message ?? e).slice(0, 200) });
    }
  }

  private async startDownloadZip(from: string, msg: Extract<BrowserMsg, { type: "file.download.zip" }>): Promise<void> {
    const zipped = buildZipArchive({ paths: msg.paths, ctx: this.policyCtx(), maxBytes: this.maxFileBytes() });
    if (!zipped.ok) {
      await this.opts.sendToBrowser(from, { type: "file.transfer.error", v: 1, reqId: msg.reqId, transferId: msg.transferId, code: zipped.code, message: zipped.message });
      return;
    }
    const rawName = msg.name?.trim() || `artifacts_${Date.now()}.zip`;
    const name = sanitizeFileName(rawName.toLowerCase().endsWith(".zip") ? rawName : `${rawName}.zip`, "artifacts.zip");
    const sha256 = sha256Bytes(zipped.data);
    const chunkSize = FILE_LIMITS.CHUNK_BYTES;
    const totalChunks = zipped.data.byteLength === 0 ? 0 : Math.ceil(zipped.data.byteLength / chunkSize);
    const st: DownloadState = {
      transferId: msg.transferId, browser: from, name, path: name,
      mime: "application/zip", size: zipped.data.byteLength, chunkSize, totalChunks, sha256,
      buffer: zipped.data, nextSeq: 0, inFlight: new Set(), ackedCount: 0, lastActiveAt: Date.now(), closed: false,
    };
    this.downloads.set(msg.transferId, st);
    await this.opts.sendToBrowser(from, {
      type: "file.transfer.meta", v: 1, reqId: msg.reqId, transferId: msg.transferId, direction: "download",
      name, path: name, size: st.size, mime: st.mime, chunkSize, totalChunks, sha256,
    });
    if (totalChunks === 0) await this.finishDownload(st);
    else await this.pumpDownload(st);
  }

  private async pumpDownload(st: DownloadState): Promise<void> {
    while (!st.closed && st.nextSeq < st.totalChunks && st.inFlight.size < FILE_LIMITS.WINDOW_SIZE) {
      const seq = st.nextSeq++;
      const offset = seq * st.chunkSize;
      const len = Math.min(st.chunkSize, st.size - offset);
      let slice: Uint8Array;
      try {
        if (st.buffer) {
          slice = st.buffer.subarray(offset, offset + len);
        } else if (st.fd !== undefined) {
          const buf = Buffer.allocUnsafe(len);
          const n = readSync(st.fd, buf, 0, len, offset);
          slice = new Uint8Array(buf.buffer, buf.byteOffset, n);
        } else {
          return;
        }
      } catch (e) {
        this.closeDownload(st);
        await this.opts.sendToBrowser(st.browser, { type: "file.transfer.error", v: 1, transferId: st.transferId, code: "read_error", message: String((e as Error).message ?? e).slice(0, 200) });
        return;
      }
      st.inFlight.add(seq);
      st.lastActiveAt = Date.now();
      await this.opts.sendToBrowser(st.browser, { type: "file.chunk", v: 1, transferId: st.transferId, seq, data: b64uEncode(slice) });
    }
  }

  private async handleDownloadAck(from: string, msg: Extract<BrowserMsg, { type: "file.chunk.ack" }>): Promise<void> {
    const st = this.downloads.get(msg.transferId);
    if (!st || st.browser !== from || st.closed) return;
    st.lastActiveAt = Date.now();
    if (st.inFlight.delete(msg.seq)) {
      st.ackedCount++;
    }
    if (st.ackedCount >= st.totalChunks && st.nextSeq >= st.totalChunks && st.inFlight.size === 0) {
      await this.finishDownload(st);
      return;
    }
    await this.pumpDownload(st);
  }

  private async finishDownload(st: DownloadState): Promise<void> {
    this.closeDownload(st);
    await this.opts.sendToBrowser(st.browser, {
      type: "file.transfer.done", v: 1, transferId: st.transferId,
      path: st.path, name: st.name, size: st.size, sha256: st.sha256,
    });
  }

  private closeDownload(st: DownloadState): void {
    if (st.closed) return;
    st.closed = true;
    this.downloads.delete(st.transferId);
    if (st.fd !== undefined) {
      try { closeSync(st.fd); } catch { /* ignore */ }
      st.fd = undefined;
    }
  }

  // ---------------- 上传（浏览器 -> PC，临时 .part 校验后落盘） ----------------

  private async startUpload(from: string, msg: Extract<BrowserMsg, { type: "file.upload.start" }>): Promise<void> {
    const maxBytes = this.maxFileBytes();
    if (msg.size > maxBytes) {
      await this.opts.sendToBrowser(from, {
        type: "file.transfer.error", v: 1, reqId: msg.reqId, transferId: msg.transferId,
        code: "too_large", message: `文件超过上传上限（${Math.round(maxBytes / 1048576)} MiB）`,
      });
      return;
    }
    let finalPath: string;
    if (msg.targetDir) {
      const check = checkWriteAccess(msg.targetDir, this.policyCtx());
      if (!check.ok || !check.resolved) {
        await this.opts.sendToBrowser(from, {
          type: "file.transfer.error", v: 1, reqId: msg.reqId, transferId: msg.transferId,
          code: check.code ?? "forbidden", message: check.message ?? "目标目录无上传权限",
        });
        return;
      }
      finalPath = allocateTargetPath(check.resolved, msg.name);
    } else {
      finalPath = allocateInboxPath(this.opts.home, msg.name);
    }

    const partPath = `${finalPath}.${msg.transferId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "up"}.part`;
    const chunkSize = FILE_LIMITS.CHUNK_BYTES;
    const totalChunks = msg.size === 0 ? 0 : Math.ceil(msg.size / chunkSize);
    try {
      const fd = openSync(partPath, "w");
      const st: UploadState = {
        transferId: msg.transferId, browser: from, name: basename(finalPath), finalPath, partPath, fd,
        expectedSize: msg.size, ...(msg.sha256 ? { expectedSha256: msg.sha256.toLowerCase() } : {}),
        chunkSize, totalChunks, nextSeq: 0, receivedBytes: 0, hash: createHash("sha256"),
        lastActiveAt: Date.now(), closed: false,
      };
      this.uploads.set(msg.transferId, st);
      await this.opts.sendToBrowser(from, {
        type: "file.transfer.meta", v: 1, reqId: msg.reqId, transferId: msg.transferId, direction: "upload",
        name: st.name, path: st.finalPath, size: msg.size, mime: msg.mime || guessMime(finalPath), chunkSize, totalChunks,
      });
      if (totalChunks === 0) {
        await this.finishUpload(st);
      }
    } catch (e) {
      try { rmSync(partPath, { force: true }); } catch { /* ignore */ }
      await this.opts.sendToBrowser(from, {
        type: "file.transfer.error", v: 1, reqId: msg.reqId, transferId: msg.transferId,
        code: "write_error", message: String((e as Error).message ?? e).slice(0, 200),
      });
    }
  }

  private async handleUploadChunk(from: string, msg: Extract<BrowserMsg, { type: "file.chunk" }>): Promise<void> {
    const st = this.uploads.get(msg.transferId);
    if (!st || st.browser !== from || st.closed) return;
    st.lastActiveAt = Date.now();
    if (msg.seq !== st.nextSeq) {
      this.abortUpload(st);
      await this.opts.sendToBrowser(from, { type: "file.transfer.error", v: 1, transferId: st.transferId, code: "bad_seq", message: `分片序号错乱（期望 ${st.nextSeq}，收到 ${msg.seq}）` });
      return;
    }
    let bytes: Uint8Array;
    try { bytes = b64uDecode(msg.data); } catch {
      this.abortUpload(st);
      await this.opts.sendToBrowser(from, { type: "file.transfer.error", v: 1, transferId: st.transferId, code: "bad_chunk", message: "分片编码无效" });
      return;
    }
    if (st.receivedBytes + bytes.byteLength > st.expectedSize) {
      this.abortUpload(st);
      await this.opts.sendToBrowser(from, { type: "file.transfer.error", v: 1, transferId: st.transferId, code: "size_mismatch", message: "上传字节数超出声明大小" });
      return;
    }
    try {
      if (bytes.byteLength > 0) {
        writeSync(st.fd, bytes, 0, bytes.byteLength, st.receivedBytes);
        st.hash.update(bytes);
        st.receivedBytes += bytes.byteLength;
      }
      st.nextSeq++;
    } catch (e) {
      this.abortUpload(st);
      await this.opts.sendToBrowser(from, { type: "file.transfer.error", v: 1, transferId: st.transferId, code: "write_error", message: String((e as Error).message ?? e).slice(0, 200) });
      return;
    }
    await this.opts.sendToBrowser(from, { type: "file.chunk.ack", v: 1, transferId: st.transferId, seq: msg.seq });
    if (st.nextSeq >= st.totalChunks) {
      await this.finishUpload(st);
    }
  }

  private async finishUpload(st: UploadState): Promise<void> {
    if (st.closed) return;
    st.closed = true;
    this.uploads.delete(st.transferId);
    try { closeSync(st.fd); } catch { /* ignore */ }
    const digest = st.hash.digest("hex");
    if (st.receivedBytes !== st.expectedSize) {
      try { rmSync(st.partPath, { force: true }); } catch { /* ignore */ }
      await this.opts.sendToBrowser(st.browser, { type: "file.transfer.error", v: 1, transferId: st.transferId, code: "size_mismatch", message: "上传文件大小不完整" });
      return;
    }
    if (st.expectedSha256 && st.expectedSha256 !== digest) {
      try { rmSync(st.partPath, { force: true }); } catch { /* ignore */ }
      await this.opts.sendToBrowser(st.browser, { type: "file.transfer.error", v: 1, transferId: st.transferId, code: "checksum_mismatch", message: "文件校验和不匹配" });
      return;
    }
    try {
      renameSync(st.partPath, st.finalPath);
    } catch (e) {
      try { rmSync(st.partPath, { force: true }); } catch { /* ignore */ }
      await this.opts.sendToBrowser(st.browser, { type: "file.transfer.error", v: 1, transferId: st.transferId, code: "write_error", message: String((e as Error).message ?? e).slice(0, 200) });
      return;
    }
    log("info", "files", "upload saved", { name: st.name, size: st.receivedBytes });
    await this.opts.sendToBrowser(st.browser, {
      type: "file.transfer.done", v: 1, transferId: st.transferId,
      path: st.finalPath, name: st.name, size: st.receivedBytes, sha256: digest,
    });
  }

  private abortUpload(st: UploadState): void {
    if (st.closed) return;
    st.closed = true;
    this.uploads.delete(st.transferId);
    try { closeSync(st.fd); } catch { /* ignore */ }
    try { rmSync(st.partPath, { force: true }); } catch { /* ignore */ }
  }

  private handleCancel(from: string, transferId: string): void {
    const d = this.downloads.get(transferId);
    if (d && d.browser === from) this.closeDownload(d);
    const u = this.uploads.get(transferId);
    if (u && u.browser === from) this.abortUpload(u);
  }

  /** 浏览器断开连接时清理其未完成传输，避免临时 .part 文件泄漏 */
  handleBrowserLeave(browser: string): void {
    for (const d of [...this.downloads.values()]) if (d.browser === browser) this.closeDownload(d);
    for (const u of [...this.uploads.values()]) if (u.browser === browser) this.abortUpload(u);
  }

  private sweepStaleTransfers(): void {
    const timeout = this.opts.transferTimeoutMs ?? 45_000;
    const now = Date.now();
    for (const d of [...this.downloads.values()]) if (now - d.lastActiveAt > timeout) this.closeDownload(d);
    for (const u of [...this.uploads.values()]) if (now - u.lastActiveAt > timeout) this.abortUpload(u);
  }
}

export { extname };
