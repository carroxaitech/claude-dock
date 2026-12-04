import { z } from "zod";

const id = z.string().min(1).max(256);
const v1 = z.literal(1);

/** 双向文件传输与产物管理限制常量（R12 / D20） */
export const FILE_LIMITS = {
  /** 单文件大小上限：50 MiB */
  MAX_FILE_BYTES: 50 * 1024 * 1024,
  /** 单片原始字节数：192 KiB（base64url + AES-GCM 信封后约 355 KiB，远低于 Hub 1 MiB 帧上限） */
  CHUNK_BYTES: 192 * 1024,
  /** 滑动窗口同时在途分片数（防止触发 Hub 2 MiB 发送缓冲背压断连） */
  WINDOW_SIZE: 2,
  /** 手机端文本/Markdown 在线预览上限：2 MiB */
  MAX_PREVIEW_BYTES: 2 * 1024 * 1024,
  /** ZIP 打包最大文件条目数 */
  MAX_ZIP_ENTRIES: 500,
  /** 单路径最大字符数 */
  MAX_PATH_LEN: 4096,
  /** 单个 base64url 分片文本上限（192 KiB base64url ≈ 262144 字符，留余量） */
  MAX_CHUNK_B64_LEN: 384 * 1024,
} as const;

export const FileRootKindSchema = z.enum(["cwd", "work", "linked", "uploads", "artifact_dir"]);
export type FileRootKind = z.infer<typeof FileRootKindSchema>;

export const FileRootSchema = z.object({
  id: z.string().min(1).max(256),
  kind: FileRootKindSchema,
  label: z.string().min(1).max(512),
  path: z.string().min(1).max(FILE_LIMITS.MAX_PATH_LEN),
  readOnly: z.boolean().optional(),
  sessionId: z.string().max(256).optional(),
});
export type FileRoot = z.infer<typeof FileRootSchema>;

export const FileEntrySchema = z.object({
  name: z.string().min(1).max(512),
  path: z.string().min(1).max(FILE_LIMITS.MAX_PATH_LEN),
  isDir: z.boolean(),
  size: z.number().int().nonnegative(),
  mtime: z.number().finite(),
  ext: z.string().max(64).optional(),
  mime: z.string().max(128).optional(),
});
export type FileEntry = z.infer<typeof FileEntrySchema>;

export const ArtifactActionSchema = z.enum(["created", "modified", "mentioned"]);
export type ArtifactAction = z.infer<typeof ArtifactActionSchema>;

export const ArtifactScopeSchema = z.enum(["cwd", "linked", "external", "uploads"]);
export type ArtifactScope = z.infer<typeof ArtifactScopeSchema>;

export const ArtifactItemSchema = z.object({
  path: z.string().min(1).max(FILE_LIMITS.MAX_PATH_LEN),
  name: z.string().min(1).max(512),
  dir: z.string().min(1).max(FILE_LIMITS.MAX_PATH_LEN),
  dirLabel: z.string().max(512),
  ext: z.string().max(64),
  size: z.number().int().nonnegative(),
  mtime: z.number().finite(),
  action: ArtifactActionSchema,
  scope: ArtifactScopeSchema,
  toolName: z.string().max(256).optional(),
  sessionId: z.string().max(256).optional(),
  sessionTitle: z.string().max(512).optional(),
  exists: z.boolean(),
});
export type ArtifactItem = z.infer<typeof ArtifactItemSchema>;

/** 浏览器 -> PC 守护进程的文件相关消息 */
export const FileBrowserMsgSchemas = [
  z.object({ type: z.literal("file.roots"), v: v1, reqId: id, sessionId: id.optional() }),
  z.object({ type: z.literal("file.list"), v: v1, reqId: id, path: z.string().min(1).max(FILE_LIMITS.MAX_PATH_LEN), sessionId: id.optional() }),
  z.object({ type: z.literal("file.artifacts"), v: v1, reqId: id, sessionId: id.optional() }),
  z.object({ type: z.literal("file.download.start"), v: v1, reqId: id, transferId: id, path: z.string().min(1).max(FILE_LIMITS.MAX_PATH_LEN), sessionId: id.optional() }),
  z.object({
    type: z.literal("file.download.zip"), v: v1, reqId: id, transferId: id,
    paths: z.array(z.string().min(1).max(FILE_LIMITS.MAX_PATH_LEN)).min(1).max(200),
    name: z.string().min(1).max(256).optional(),
    sessionId: id.optional(),
  }),
  z.object({
    type: z.literal("file.upload.start"), v: v1, reqId: id, transferId: id,
    name: z.string().min(1).max(512),
    size: z.number().int().nonnegative().max(FILE_LIMITS.MAX_FILE_BYTES),
    mime: z.string().max(128).optional(),
    sha256: z.string().max(128).optional(),
    targetDir: z.string().min(1).max(FILE_LIMITS.MAX_PATH_LEN).optional(),
    sessionId: id.optional(),
  }),
  z.object({ type: z.literal("file.chunk"), v: v1, transferId: id, seq: z.number().int().nonnegative(), data: z.string().max(FILE_LIMITS.MAX_CHUNK_B64_LEN) }),
  z.object({ type: z.literal("file.chunk.ack"), v: v1, transferId: id, seq: z.number().int().nonnegative() }),
  z.object({ type: z.literal("file.cancel"), v: v1, transferId: id, reason: z.string().max(512).optional() }),
] as const;

/** PC 守护进程 -> 浏览器的文件相关消息 */
export const FileAgentMsgSchemas = [
  z.object({ type: z.literal("artifacts"), v: v1, sessionId: id, reset: z.boolean(), items: z.array(ArtifactItemSchema) }),
  z.object({
    type: z.literal("file.roots.result"), v: v1, reqId: id,
    roots: z.array(FileRootSchema), allowAnyDir: z.boolean(), maxFileBytes: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("file.list.result"), v: v1, reqId: id,
    path: z.string().max(FILE_LIMITS.MAX_PATH_LEN),
    parent: z.string().max(FILE_LIMITS.MAX_PATH_LEN).nullable(),
    readOnly: z.boolean(),
    entries: z.array(FileEntrySchema),
    error: z.string().max(1024).optional(),
  }),
  z.object({
    type: z.literal("file.artifacts.result"), v: v1, reqId: id,
    sessionId: id.optional(),
    items: z.array(ArtifactItemSchema),
  }),
  z.object({
    type: z.literal("file.transfer.meta"), v: v1, reqId: id.optional(), transferId: id,
    direction: z.enum(["download", "upload"]),
    name: z.string().min(1).max(512),
    path: z.string().min(1).max(FILE_LIMITS.MAX_PATH_LEN),
    size: z.number().int().nonnegative(),
    mime: z.string().max(128),
    chunkSize: z.number().int().positive(),
    totalChunks: z.number().int().nonnegative(),
    sha256: z.string().max(128).optional(),
  }),
  z.object({ type: z.literal("file.chunk"), v: v1, transferId: id, seq: z.number().int().nonnegative(), data: z.string().max(FILE_LIMITS.MAX_CHUNK_B64_LEN) }),
  z.object({ type: z.literal("file.chunk.ack"), v: v1, transferId: id, seq: z.number().int().nonnegative() }),
  z.object({
    type: z.literal("file.transfer.done"), v: v1, transferId: id,
    path: z.string().min(1).max(FILE_LIMITS.MAX_PATH_LEN),
    name: z.string().min(1).max(512),
    size: z.number().int().nonnegative(),
    sha256: z.string().max(128),
  }),
  z.object({
    type: z.literal("file.transfer.error"), v: v1, reqId: id.optional(), transferId: id,
    code: z.string().min(1).max(128), message: z.string().max(1024),
  }),
] as const;
