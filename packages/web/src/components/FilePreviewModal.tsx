import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { FILE_LIMITS } from "@claudedock/shared";
import { MARKDOWN_COMPONENTS, REMARK_PLUGINS } from "./blocks/blocks";
import type { HubClient } from "../lib/hub-client";
import {
  downloadFile, formatFileSize, isImageFile, isMarkdownFile, isTextPreviewable,
  triggerBrowserDownload, type DownloadResult, type TransferProgress,
} from "../lib/file-transfer";

export interface PreviewTarget {
  path: string;
  name?: string;
}

export default function FilePreviewModal({ target, sessionId, client, onClose, onAttachPath }: {
  target: PreviewTarget;
  sessionId?: string;
  client: HubClient;
  onClose: () => void;
  onAttachPath?: (ref: { path: string; name: string; size: number; mime: string }) => void;
}) {
  const [progress, setProgress] = useState<TransferProgress>({ loaded: 0, total: 0, percent: 0 });
  const [result, setResult] = useState<DownloadResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rawMode, setRawMode] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    abortRef.current = ctl;
    setResult(null);
    setError(null);
    setProgress({ loaded: 0, total: 0, percent: 0 });
    void downloadFile(client, target.path, {
      ...(sessionId ? { sessionId } : {}),
      signal: ctl.signal,
      onProgress: setProgress,
    }).then((res) => {
      if (!ctl.signal.aborted) setResult(res);
    }).catch((err) => {
      if (!ctl.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    });
    return () => { ctl.abort(); };
  }, [client, target.path, sessionId]);

  const imgUrl = useMemo(() => {
    if (!result || !isImageFile(result.name, result.mime)) return null;
    return URL.createObjectURL(result.blob);
  }, [result]);
  useEffect(() => () => { if (imgUrl) URL.revokeObjectURL(imgUrl); }, [imgUrl]);

  const textContent = useMemo(() => {
    if (!result) return null;
    if (!isTextPreviewable(result.name, result.mime)) return null;
    if (result.size > FILE_LIMITS.MAX_PREVIEW_BYTES) return null;
    try { return new TextDecoder("utf-8", { fatal: false }).decode(result.bytes); } catch { return null; }
  }, [result]);

  const isMd = result ? isMarkdownFile(result.name) : false;

  async function copyText() {
    if (!textContent) return;
    try {
      await navigator.clipboard?.writeText(textContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch { /* ignore */ }
  }

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="file-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="文件预览">
        <header className="file-modal-head">
          <div className="file-modal-title-wrap">
            <div className="file-modal-title">{result?.name ?? target.name ?? target.path.split(/[\\/]/).pop()}</div>
            <div className="muted file-modal-path">{target.path}</div>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭预览" onClick={onClose}>✕</button>
        </header>

        <div className="file-modal-bar">
          {result && <span className="muted">{formatFileSize(result.size)}</span>}
          {isMd && textContent !== null && (
            <button type="button" className="btn mini-action" onClick={() => setRawMode((r) => !r)}>{rawMode ? "渲染" : "源码"}</button>
          )}
          {textContent !== null && (!isMd || rawMode) && (
            <button type="button" className="btn mini-action" onClick={() => setWrap((w) => !w)}>{wrap ? "横向滚动" : "换行"}</button>
          )}
          {textContent !== null && (
            <button type="button" className="btn mini-action" onClick={() => void copyText()}>{copied ? "已复制" : "复制"}</button>
          )}
          {result && onAttachPath && (
            <button type="button" className="btn mini-action" onClick={() => {
              onAttachPath({ path: result.path, name: result.name, size: result.size, mime: result.mime });
              onClose();
            }}>引用到会话</button>
          )}
          {result && (
            <button type="button" className="btn btn-primary mini-action" onClick={() => triggerBrowserDownload(result.blob, result.name)}>下载</button>
          )}
        </div>

        <div className="file-modal-body">
          {!result && !error && (
            <div className="file-loading">
              <div>正在加载文件… {progress.percent}%</div>
              <div className="progress-track"><div className="progress-fill" style={{ width: `${progress.percent}%` }} /></div>
              <div className="muted">{formatFileSize(progress.loaded)}{progress.total > 0 ? ` / ${formatFileSize(progress.total)}` : ""}</div>
              <button type="button" className="btn" onClick={() => { abortRef.current?.abort(); onClose(); }}>取消</button>
            </div>
          )}
          {error && <div className="err-text">{error}</div>}
          {result && imgUrl && (
            <div className="file-img-wrap">
              <img src={imgUrl} alt={result.name} className="file-img" />
            </div>
          )}
          {result && !imgUrl && textContent !== null && (
            isMd && !rawMode
              ? <div className="md file-md-body"><ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>{textContent}</ReactMarkdown></div>
              : <pre className={wrap ? "code code-wrap file-text-body" : "code file-text-body"}><code>{textContent}</code></pre>
          )}
          {result && !imgUrl && textContent === null && (
            <div className="file-binary-box">
              <div className="card-title">{result.name}</div>
              <div className="muted">类型：{result.mime}</div>
              <div className="muted">大小：{formatFileSize(result.size)}</div>
              <p className="muted">此文件不支持在线预览，请点击下方按钮保存到手机。</p>
              <button type="button" className="btn btn-primary" onClick={() => triggerBrowserDownload(result.blob, result.name)}>保存到手机</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
