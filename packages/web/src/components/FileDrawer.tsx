import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ArtifactItem, FileEntry, FileRoot } from "@claudedock/shared";
import type { HubClient } from "../lib/hub-client";
import {
  downloadFile, downloadZip, fetchFileArtifacts, fetchFileList, fetchFileRoots,
  formatFileSize, triggerBrowserDownload, uploadFile, type TransferProgress,
} from "../lib/file-transfer";
import { useStore } from "../state/store";
import FilePreviewModal, { type PreviewTarget } from "./FilePreviewModal";

type Tab = "artifacts" | "browse" | "uploads";

function scopeBadge(a: ArtifactItem): string {
  if (a.scope === "cwd") return `项目 · ${a.dirLabel}`;
  if (a.scope === "linked") return `关联 · ${a.dirLabel}`;
  if (a.scope === "uploads") return "已上传";
  return `外部 · ${a.dirLabel}`;
}

export default function FileDrawer({ sessionId, client, onClose, onAttachPath }: {
  sessionId?: string;
  client: HubClient;
  onClose: () => void;
  onAttachPath?: (ref: { path: string; name: string; size: number; mime: string }) => void;
}) {
  const state = useStore();
  const liveArtifacts = sessionId ? (state.artifacts[sessionId] ?? []) : [];
  const [tab, setTab] = useState<Tab>(sessionId ? "artifacts" : "browse");
  const [remoteArtifacts, setRemoteArtifacts] = useState<ArtifactItem[] | null>(null);
  const [roots, setRoots] = useState<FileRoot[]>([]);
  const [allowAnyDir, setAllowAnyDir] = useState(false);
  const [curPath, setCurPath] = useState("");
  const [parentPath, setParentPath] = useState<string | null>(null);
  const [readOnly, setReadOnly] = useState(true);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [uploadsEntries, setUploadsEntries] = useState<FileEntry[]>([]);
  const [uploadsPath, setUploadsPath] = useState("");
  const [uploadsParent, setUploadsParent] = useState<string | null>(null);
  const [customPath, setCustomPath] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busyText, setBusyText] = useState<string | null>(null);
  const [busyProgress, setBusyProgress] = useState<TransferProgress | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const artifacts = useMemo(() => {
    const merged = new Map<string, ArtifactItem>();
    for (const a of remoteArtifacts ?? []) merged.set(a.path.toLowerCase(), a);
    for (const a of liveArtifacts) merged.set(a.path.toLowerCase(), a);
    return [...merged.values()].sort((a, b) => b.mtime - a.mtime);
  }, [remoteArtifacts, liveArtifacts]);

  const loadDir = useCallback(async (path: string, isUploads = false) => {
    setNote(null);
    try {
      const r = await fetchFileList(client, path, sessionId);
      if (isUploads) {
        setUploadsPath(r.path);
        setUploadsParent(r.parent);
        setUploadsEntries(r.entries);
      } else {
        setCurPath(r.path);
        setParentPath(r.parent);
        setReadOnly(r.readOnly);
        setEntries(r.entries);
      }
      if (r.error) setNote(r.error);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  }, [client, sessionId]);

  const refreshAll = useCallback(async () => {
    setNote(null);
    try {
      const [rootsRes, artList] = await Promise.all([
        fetchFileRoots(client, sessionId),
        fetchFileArtifacts(client, sessionId),
      ]);
      setRoots(rootsRes.roots);
      setAllowAnyDir(rootsRes.allowAnyDir);
      setRemoteArtifacts(artList);
      const firstBrowse = rootsRes.roots.find((r) => r.kind === "cwd") ?? rootsRes.roots.find((r) => r.kind !== "uploads") ?? rootsRes.roots[0];
      if (firstBrowse && !curPath) await loadDir(firstBrowse.path, false);
      const upRoot = rootsRes.roots.find((r) => r.kind === "uploads");
      if (upRoot) await loadDir(upRoot.path, true);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  }, [client, sessionId, curPath, loadDir]);

  useEffect(() => { void refreshAll(); }, [refreshAll]);

  function toggleSelect(path: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path); else next.add(path);
      return next;
    });
  }

  async function doDirectDownload(path: string, name: string) {
    setNote(null);
    const ctl = new AbortController();
    abortRef.current = ctl;
    setBusyText(`正在下载 ${name}…`);
    setBusyProgress({ loaded: 0, total: 0, percent: 0 });
    try {
      const res = await downloadFile(client, path, { ...(sessionId ? { sessionId } : {}), signal: ctl.signal, onProgress: setBusyProgress });
      triggerBrowserDownload(res.blob, res.name);
      setNote(`已下载：${res.name}`);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      abortRef.current = null;
      setBusyText(null);
      setBusyProgress(null);
    }
  }

  async function doZipDownload() {
    const list = [...selected];
    if (list.length === 0) return;
    setNote(null);
    const ctl = new AbortController();
    abortRef.current = ctl;
    setBusyText(`正在打包 ${list.length} 项…`);
    setBusyProgress({ loaded: 0, total: 0, percent: 0 });
    try {
      const res = await downloadZip(client, list, { ...(sessionId ? { sessionId } : {}), signal: ctl.signal, onProgress: setBusyProgress });
      triggerBrowserDownload(res.blob, res.name);
      setSelected(new Set());
      setNote(`已打包下载：${res.name}（${formatFileSize(res.size)}）`);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      abortRef.current = null;
      setBusyText(null);
      setBusyProgress(null);
    }
  }

  async function doUploadFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    const targetDir = tab === "uploads" ? undefined : (curPath && !readOnly ? curPath : undefined);
    setNote(null);
    const uploaded: Array<{ path: string; name: string; size: number; mime: string }> = [];
    for (const file of Array.from(fileList)) {
      const ctl = new AbortController();
      abortRef.current = ctl;
      setBusyText(`正在上传 ${file.name}…`);
      setBusyProgress({ loaded: 0, total: file.size, percent: 0 });
      try {
        const res = await uploadFile(client, file, {
          ...(targetDir ? { targetDir } : {}),
          ...(sessionId ? { sessionId } : {}),
          signal: ctl.signal,
          onProgress: setBusyProgress,
        });
        uploaded.push(res);
      } catch (e) {
        setNote(`上传「${file.name}」失败：${e instanceof Error ? e.message : String(e)}`);
        break;
      } finally {
        abortRef.current = null;
      }
    }
    setBusyText(null);
    setBusyProgress(null);
    if (uploaded.length > 0) {
      setNote(`已上传 ${uploaded.length} 个文件：${uploaded.map((u) => u.name).join("、")}`);
      if (tab === "uploads" && uploadsPath) await loadDir(uploadsPath, true);
      else if (curPath) await loadDir(curPath, false);
    }
  }

  function jumpToDir(dir: string) {
    setTab("browse");
    setSelected(new Set());
    void loadDir(dir, false);
  }

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="file-drawer" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="文件与产物">
        <header className="file-modal-head">
          <div className="file-modal-title">📁 文件与产物</div>
          <div className="row">
            <button type="button" className="btn mini-action" onClick={() => void refreshAll()}>刷新</button>
            <button type="button" className="icon-btn" aria-label="关闭文件面板" onClick={onClose}>✕</button>
          </div>
        </header>

        <div className="file-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "artifacts"} className={tab === "artifacts" ? "file-tab active" : "file-tab"}
            onClick={() => { setTab("artifacts"); setSelected(new Set()); }}>
            本次产出{artifacts.length > 0 ? ` (${artifacts.length})` : ""}
          </button>
          <button type="button" role="tab" aria-selected={tab === "browse"} className={tab === "browse" ? "file-tab active" : "file-tab"}
            onClick={() => { setTab("browse"); setSelected(new Set()); }}>
            工作区与关联目录
          </button>
          <button type="button" role="tab" aria-selected={tab === "uploads"} className={tab === "uploads" ? "file-tab active" : "file-tab"}
            onClick={() => { setTab("uploads"); setSelected(new Set()); }}>
            已上传
          </button>
        </div>

        <input ref={uploadInputRef} type="file" multiple style={{ display: "none" }}
          onChange={(e) => { void doUploadFiles(e.target.files); e.target.value = ""; }} />

        {busyText && (
          <div className="file-busy-bar">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <span>{busyText} {busyProgress ? `${busyProgress.percent}%` : ""}</span>
              <button type="button" className="btn mini-action" onClick={() => abortRef.current?.abort()}>取消</button>
            </div>
            {busyProgress && <div className="progress-track"><div className="progress-fill" style={{ width: `${busyProgress.percent}%` }} /></div>}
          </div>
        )}
        {note && <div className="file-note" role="status">{note}</div>}

        {selected.size > 0 && (
          <div className="file-select-bar">
            <span>已选 {selected.size} 项</span>
            <div className="row">
              <button type="button" className="btn mini-action" onClick={() => setSelected(new Set())}>清空</button>
              <button type="button" className="btn btn-primary mini-action" disabled={!!busyText} onClick={() => void doZipDownload()}>打包下载 ZIP</button>
            </div>
          </div>
        )}

        <div className="file-drawer-body">
          {tab === "artifacts" && (
            <div className="file-list">
              {artifacts.length === 0 && (
                <p className="muted" style={{ padding: "12px 4px" }}>
                  本会话暂未捕获到产出文件。Claude 使用 Write/Edit 或输出生成路径后会自动出现在这里（含关联项目与其他外部文件夹产物）。
                </p>
              )}
              {artifacts.map((a) => (
                <div key={a.path} className="file-row">
                  <label className="file-check">
                    <input type="checkbox" checked={selected.has(a.path)} disabled={!a.exists} onChange={() => toggleSelect(a.path)} />
                  </label>
                  <button type="button" className="file-main" disabled={!a.exists} onClick={() => setPreview({ path: a.path, name: a.name })}>
                    <span className="file-name">{a.name}{!a.exists ? "（已删除）" : ""}</span>
                    <span className="file-meta">
                      {a.toolName === "send_file" && <span className="badge scope-sent">已发送</span>}
                      <span className={`badge scope-${a.scope}`}>{scopeBadge(a)}</span>
                      <span className="muted">{formatFileSize(a.size)}</span>
                    </span>
                  </button>
                  <div className="file-actions">
                    <button type="button" className="btn mini-action" title="查看所在目录" onClick={() => jumpToDir(a.dir)}>目录</button>
                    {onAttachPath && a.exists && (
                      <button type="button" className="btn mini-action" onClick={() => {
                        onAttachPath({ path: a.path, name: a.name, size: a.size, mime: "application/octet-stream" });
                        onClose();
                      }}>引用</button>
                    )}
                    <button type="button" className="btn btn-primary mini-action" disabled={!a.exists || !!busyText}
                      onClick={() => void doDirectDownload(a.path, a.name)}>下载</button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {tab === "browse" && (
            <>
              <div className="root-chips">
                {roots.filter((r) => r.kind !== "uploads").map((r) => (
                  <button key={r.id} type="button"
                    className={curPath.toLowerCase() === r.path.toLowerCase() ? "btn btn-primary root-chip" : "btn root-chip"}
                    onClick={() => { setSelected(new Set()); void loadDir(r.path, false); }}>
                    {r.label}
                  </button>
                ))}
              </div>
              {allowAnyDir && (
                <div className="row path-jump-row">
                  <input className="text-input" placeholder="输入任意本机绝对路径（allowAnyDir）" value={customPath}
                    onChange={(e) => setCustomPath(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter" && customPath.trim()) void loadDir(customPath.trim(), false); }} />
                  <button type="button" className="btn mini-action" onClick={() => { if (customPath.trim()) void loadDir(customPath.trim(), false); }}>前往</button>
                </div>
              )}
              <div className="dir-bar">
                {parentPath && <button type="button" className="btn mini-action" onClick={() => { setSelected(new Set()); void loadDir(parentPath, false); }}>↑ 上级</button>}
                <span className="muted dir-path" title={curPath}>{curPath || "请选择目录"}</span>
                {!readOnly && curPath && (
                  <button type="button" className="btn btn-primary mini-action" disabled={!!busyText} onClick={() => uploadInputRef.current?.click()}>⬆ 上传</button>
                )}
              </div>
              <div className="file-list">
                {entries.length === 0 && <p className="muted" style={{ padding: "12px 4px" }}>空目录或暂无内容。</p>}
                {entries.map((ent) => (
                  <div key={ent.path} className="file-row">
                    <label className="file-check">
                      <input type="checkbox" checked={selected.has(ent.path)} onChange={() => toggleSelect(ent.path)} />
                    </label>
                    <button type="button" className="file-main" onClick={() => {
                      if (ent.isDir) { setSelected(new Set()); void loadDir(ent.path, false); }
                      else setPreview({ path: ent.path, name: ent.name });
                    }}>
                      <span className="file-name">{ent.isDir ? "📁 " : "📄 "}{ent.name}</span>
                      <span className="muted file-meta">{ent.isDir ? "文件夹" : formatFileSize(ent.size)}</span>
                    </button>
                    {!ent.isDir && (
                      <div className="file-actions">
                        {onAttachPath && (
                          <button type="button" className="btn mini-action" onClick={() => {
                            onAttachPath({ path: ent.path, name: ent.name, size: ent.size, mime: ent.mime || "application/octet-stream" });
                            onClose();
                          }}>引用</button>
                        )}
                        <button type="button" className="btn btn-primary mini-action" disabled={!!busyText}
                          onClick={() => void doDirectDownload(ent.path, ent.name)}>下载</button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}

          {tab === "uploads" && (
            <>
              <div className="dir-bar">
                {uploadsParent && <button type="button" className="btn mini-action" onClick={() => void loadDir(uploadsParent, true)}>↑ 上级</button>}
                <span className="muted dir-path" title={uploadsPath}>{uploadsPath || "state/uploads"}</span>
                <button type="button" className="btn btn-primary mini-action" disabled={!!busyText} onClick={() => uploadInputRef.current?.click()}>⬆ 上传文件</button>
              </div>
              <div className="file-list">
                {uploadsEntries.length === 0 && <p className="muted" style={{ padding: "12px 4px" }}>还没有上传过文件。点击右上角「上传文件」或在对话输入框点「📎」上传。</p>}
                {uploadsEntries.map((ent) => (
                  <div key={ent.path} className="file-row">
                    <button type="button" className="file-main" onClick={() => {
                      if (ent.isDir) void loadDir(ent.path, true);
                      else setPreview({ path: ent.path, name: ent.name });
                    }}>
                      <span className="file-name">{ent.isDir ? "📁 " : "📄 "}{ent.name}</span>
                      <span className="muted file-meta">{ent.isDir ? "日期目录" : formatFileSize(ent.size)}</span>
                    </button>
                    {!ent.isDir && (
                      <div className="file-actions">
                        {onAttachPath && (
                          <button type="button" className="btn mini-action" onClick={() => {
                            onAttachPath({ path: ent.path, name: ent.name, size: ent.size, mime: ent.mime || "application/octet-stream" });
                            onClose();
                          }}>发给 Claude</button>
                        )}
                        <button type="button" className="btn btn-primary mini-action" disabled={!!busyText}
                          onClick={() => void doDirectDownload(ent.path, ent.name)}>下载</button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      {preview && (
        <FilePreviewModal target={preview} sessionId={sessionId} client={client} onClose={() => setPreview(null)} onAttachPath={onAttachPath} />
      )}
    </div>
  );
}
