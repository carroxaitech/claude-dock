import { useEffect, useRef, useState } from "react";
import type { HubClient } from "../lib/hub-client";
import { newReqId } from "../lib/hub-client";
import { enterSubmitted } from "../lib/format";
import { formatFileSize, formatUploadPromptText, uploadFile } from "../lib/file-transfer";
import { useStore } from "../state/store";

export interface AttachedFileItem {
  id: string;
  name: string;
  size: number;
  mime: string;
  status: "uploading" | "ready" | "error";
  percent: number;
  path?: string;
  error?: string;
  rawFile?: File;
  abort?: AbortController;
}

/**
 * 底部输入栏（P18-S2 / R12）：贴底；虚拟键盘的回车键直接发送（键盘上显示"发送"）。
 * R12：增加「📎」上传图片/文件并直接发送给 PC Claude Code 处理（支持相册返回重连等待、失败拦截与一键重试、剪贴板贴图）。
 */
export default function InputBar({ sessionId, client, onSlashCommand, externalAttachments, onConsumeExternal }: {
  sessionId: string;
  client: HubClient;
  onSlashCommand: () => void;
  externalAttachments?: Array<{ path: string; name: string; size: number; mime: string }>;
  onConsumeExternal?: () => void;
}) {
  const state = useStore();
  const phase = state.states[sessionId]?.phase;
  const running = phase === "thinking" || phase === "tool" || phase === "compacting";
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const [attachments, setAttachments] = useState<AttachedFileItem[]>([]);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const shiftEnter = useRef(false);

  // 将文件抽屉点选「引用到会话」的外部文件并入附件栏
  useEffect(() => {
    if (!externalAttachments?.length) return;
    setAttachments((prev) => {
      const next = [...prev];
      for (const ext of externalAttachments) {
        if (next.some((a) => a.path && a.path.toLowerCase() === ext.path.toLowerCase())) continue;
        next.push({ id: newReqId(), name: ext.name, size: ext.size, mime: ext.mime, status: "ready", percent: 100, path: ext.path });
      }
      return next;
    });
    onConsumeExternal?.();
  }, [externalAttachments, onConsumeExternal]);

  function autoGrow() {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(140, el.scrollHeight)}px`;
  }

  function runUploadItem(id: string, file: File) {
    const ctl = new AbortController();
    setAttachments((prev) => prev.map((a) => (a.id === id ? { ...a, status: "uploading", percent: 0, error: undefined, abort: ctl } : a)));
    void uploadFile(client, file, {
      sessionId,
      signal: ctl.signal,
      onProgress: (p) => {
        setAttachments((prev) => prev.map((a) => (a.id === id ? { ...a, percent: p.percent } : a)));
      },
    }).then((res) => {
      setAttachments((prev) => prev.map((a) => (a.id === id ? { ...a, status: "ready", percent: 100, path: res.path, name: res.name, size: res.size, mime: res.mime, error: undefined, abort: undefined } : a)));
    }).catch((err) => {
      if (ctl.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      setAttachments((prev) => prev.map((a) => (a.id === id ? { ...a, status: "error", error: msg, abort: undefined } : a)));
    });
  }

  function startUploads(files: File[]) {
    if (!files.length) return;
    setNote("");
    for (const file of files) {
      const id = newReqId();
      const entry: AttachedFileItem = {
        id, name: file.name || "image.png", size: file.size,
        mime: file.type || "application/octet-stream", status: "uploading", percent: 0, rawFile: file,
      };
      setAttachments((prev) => [...prev, entry]);
      runUploadItem(id, file);
    }
  }

  function retryAttachment(id: string) {
    const item = attachments.find((a) => a.id === id);
    if (!item?.rawFile) return;
    setNote("");
    runUploadItem(id, item.rawFile);
  }

  function removeAttachment(id: string) {
    setAttachments((prev) => {
      const item = prev.find((a) => a.id === id);
      item?.abort?.abort();
      return prev.filter((a) => a.id !== id);
    });
  }

  const uploading = attachments.some((a) => a.status === "uploading");
  const hasFailed = attachments.some((a) => a.status === "error");
  const readyFiles = attachments.filter((a) => a.status === "ready" && a.path);

  async function send(force = false, value?: string) {
    if (uploading) { setNote("文件正在上传，请等待上传完成后再发送…"); return; }
    if (hasFailed) { setNote("有附件上传失败，请先点击「重试」或移除失败附件后再发送"); return; }
    const raw = (value ?? text).trimEnd();
    if (!raw.trim() && readyFiles.length === 0) return;
    const payload = readyFiles.length > 0
      ? formatUploadPromptText(readyFiles.map((f) => ({ path: f.path!, size: f.size, mime: f.mime })), raw)
      : raw;
    const keptAttachments = [...attachments];
    setText("");
    setAttachments([]);
    requestAnimationFrame(autoGrow);
    const r = await client.request({ type: "input.text", v: 1, reqId: newReqId(), sessionId, text: payload, ...(force ? { force: true } : {}) });
    if (r.ok) {
      setNote("");
      if (readyFiles.length === 0 && raw.trimStart().startsWith("/")) onSlashCommand();
      return;
    }
    setText(raw); // 失败时把文字与附件还回去
    setAttachments(keptAttachments);
    if (r.code === "pc_typing" && !force) {
      if (window.confirm("电脑上可能正在输入，仍要发送吗？")) void send(true, raw);
      return;
    }
    setNote(r.message ?? `发送失败（${r.code ?? "unknown"}）`);
  }

  // 原生 beforeinput：手机输入法的回车通常表现为 insertLineBreak / insertParagraph（React 的 onBeforeInput 是模拟事件，不可靠）
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onBefore = (ev: Event) => {
      const ie = ev as InputEvent;
      if (ie.inputType !== "insertLineBreak" && ie.inputType !== "insertParagraph") return;
      if (shiftEnter.current) { shiftEnter.current = false; return; }
      ie.preventDefault();
      void sendRef.current();
    };
    el.addEventListener("beforeinput", onBefore);
    return () => el.removeEventListener("beforeinput", onBefore);
  }, []);

  async function stop() {
    await client.request({ type: "input.keys", v: 1, reqId: newReqId(), sessionId, keys: ["esc"] });
  }

  const canSend = !uploading && !hasFailed && (!!text.trim() || readyFiles.length > 0);

  return (
    <div className="input-bar">
      {note && <div className="muted input-note" role="status">{note}</div>}
      {attachments.length > 0 && (
        <div className="attach-strip" aria-label="待发送附件">
          {attachments.map((a) => (
            <div key={a.id} className={`attach-chip st-${a.status}`}>
              <span className="attach-name" title={a.path ?? a.name}>
                {a.status === "uploading"
                  ? `⬆ 上传中 ${a.name} (${a.percent}%)`
                  : a.status === "error"
                    ? `⚠ ${a.name}：${a.error ?? "失败"}`
                    : `✅ ${a.name} (${formatFileSize(a.size)})`}
              </span>
              {a.status === "error" && a.rawFile && (
                <button type="button" className="attach-retry" onClick={() => retryAttachment(a.id)}>重试</button>
              )}
              <button type="button" className="attach-del" aria-label={`移除 ${a.name}`} onClick={() => removeAttachment(a.id)}>✕</button>
            </div>
          ))}
        </div>
      )}
      <input ref={fileInputRef} type="file" multiple style={{ display: "none" }}
        onClick={(e) => { (e.currentTarget as HTMLInputElement).value = ""; }}
        onChange={(e) => {
          const files = e.target.files ? Array.from(e.target.files) : [];
          if (files.length) startUploads(files);
        }} />
      <div className="input-row">
        <button type="button" className="btn attach-btn" aria-label="上传图片或文件" title="上传图片/文件给 Claude"
          disabled={!state.deviceOnline} onClick={() => fileInputRef.current?.click()}>📎</button>
        <textarea ref={ref} className="input-text" rows={1} value={text}
          placeholder={readyFiles.length > 0 ? "输入处理要求（留空则让 Claude 自动分析）…" : "输入指令，或 /命令…"}
          enterKeyHint="send"
          onPaste={(e) => {
            const pastedFiles = Array.from(e.clipboardData?.files ?? []);
            if (pastedFiles.length > 0) {
              e.preventDefault();
              startUploads(pastedFiles);
            }
          }}
          onChange={(e) => {
            const next = e.target.value;
            // 兜底：输入法插入了一个回车（没有触发 keydown / beforeinput）→ 视为发送
            if (enterSubmitted(text, next)) { void send(false, text); return; }
            setText(next); autoGrow();
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            if (e.shiftKey) { shiftEnter.current = true; return; }
            e.preventDefault(); void send();
          }} />
        {running && <button type="button" className="btn btn-danger send-btn" onClick={() => void stop()}>停止</button>}
        <button type="button" className="btn btn-primary send-btn" disabled={!canSend} onClick={() => void send()}>发送</button>
      </div>
    </div>
  );
}
