import { memo, useEffect, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { diffLines } from "diff";
import type { Block } from "@claudedock/shared";
import type { HubClient } from "../../lib/hub-client";
import { newReqId } from "../../lib/hub-client";
import { CATEGORY_ICON, decisionRecordLabel, formatClock, formatDuration } from "../../lib/format";
import { formatFileSize } from "../../lib/file-transfer";
import { isSendFileTool, summarizeStepGroup, type StepBlock } from "../../lib/timeline";
import { useStore } from "../../state/store";

export function UserBlock({ block }: { block: Extract<Block, { kind: "user" }> }) {
  const from = block.origin === "phone" ? "手机" : block.origin === "pc" ? "电脑" : "";
  return (
    <div className="blk blk-user">
      <div className="bubble">{block.text}</div>
      <div className="blk-meta">{from && <span>{from} · </span>}{formatClock(block.ts)}</div>
    </div>
  );
}

export function CodeBlock({ code }: { code: string }) {
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  function copy() {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    }).catch(() => undefined);
  }
  return (
    <div className="codewrap">
      <div className="codebar">
        <button type="button" className="mini-btn" onClick={copy}>{copied ? "已复制" : "复制"}</button>
        <button type="button" className={wrap ? "mini-btn active" : "mini-btn"} onClick={() => setWrap((w) => !w)}>{wrap ? "横向滚动" : "换行"}</button>
      </div>
      <pre className={wrap ? "code code-wrap" : "code"}><code>{code}</code></pre>
    </div>
  );
}

/** 顶层稳定常量：避免 ReactMarkdown 在父组件重渲染时卸载重建 CodeBlock / 表格并丢失滚动与换行状态 */
export const REMARK_PLUGINS = [remarkGfm];
export const MARKDOWN_COMPONENTS: Components = {
  code(props) {
    const { children, className } = props;
    const text = String(children ?? "");
    const inline = !className && !text.includes("\n");
    return inline ? <code className="inline-code">{text}</code> : <CodeBlock code={text.replace(/\n$/, "")} />;
  },
  pre(props) { return <>{props.children}</>; },
  table(props) { return <div className="md-table-wrap"><table>{props.children}</table></div>; },
};

export const AssistantBlock = memo(function AssistantBlock({ block, sessionId, onOpenFile }: {
  block: Extract<Block, { kind: "assistant" }>; sessionId?: string; onOpenFile?: (path: string, name?: string) => void;
}) {
  const artifacts = useStore().artifacts[sessionId ?? ""] ?? [];
  const mentioned = block.final && onOpenFile && artifacts.length > 0
    ? artifacts.filter((a) => a.exists && (block.markdown.includes(a.path) || block.markdown.includes(a.name))).slice(0, 6)
    : [];
  return (
    <div className="blk blk-assistant md">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>{block.markdown}</ReactMarkdown>
      {mentioned.length > 0 && (
        <div className="file-chips">
          {mentioned.map((a) => (
            <button key={a.path} type="button" className="btn file-chip" onClick={() => onOpenFile?.(a.path, a.name)}>
              📄 {a.name}
            </button>
          ))}
        </div>
      )}
      {block.final && <div className="blk-meta">最终回复</div>}
    </div>
  );
});

function extractToolFilePath(inputPreview: string): string | null {
  try {
    const obj = JSON.parse(inputPreview) as Record<string, unknown>;
    const p = typeof obj.file_path === "string" ? obj.file_path : (typeof obj.path === "string" ? obj.path : "");
    return p.trim() || null;
  } catch {
    return null;
  }
}

export function extractSendFilePaths(inputPreview: string): string[] {
  try {
    const obj = JSON.parse(inputPreview) as Record<string, unknown>;
    if (Array.isArray(obj.paths)) {
      return obj.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim());
    }
    if (typeof obj.path === "string" && obj.path.trim()) return [obj.path.trim()];
    return [];
  } catch {
    return [];
  }
}

function fileBasename(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export function ToolBlock({ block, sessionId, client, onOpenFile }: {
  block: Extract<Block, { kind: "tool" }>; sessionId: string; client: HubClient; onOpenFile?: (path: string, name?: string) => void;
}) {
  const [open, setOpen] = useState(false); // R9：工具默认折叠为一行摘要（P18-S5：进行中的提问工具不再展开整段参数）
  const [, tick] = useState(0);
  const store = useStore();
  const full = store.fullResults[`${sessionId}:${block.id}`];
  const sessionArtifacts = store.artifacts[sessionId] ?? [];
  useEffect(() => {
    if (block.status !== "running") return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [block.status]);
  const icon = CATEGORY_ICON[block.category] ?? "•";
  const status = block.status === "running"
    ? `◌ ${formatDuration(Date.now() - block.startedAt)}`
    : block.status === "ok" ? `✓ ${block.durationMs !== undefined ? formatDuration(block.durationMs) : ""}`
    : block.status === "error" ? (block.error === "已中断" ? "已中断" : "✗ 失败")
    : "⊘ 已拒绝";
  const isSendFile = isSendFileTool(block);
  const sentPaths = isSendFile ? extractSendFilePaths(block.inputPreview) : [];
  const filePath = !isSendFile && block.category === "file" ? extractToolFilePath(block.inputPreview) : null;
  // P18-S8：与命令行版一致，默认只显示一行（图标 · 标题 · 状态），点按展开参数与结果；send_file 直接露出可点击文件卡片
  return (
    <div className={`blk blk-tool st-${block.status}${isSendFile ? " blk-send-file" : ""}`}>
      <button type="button" className="tool-head" onClick={() => setOpen((o) => !o)} aria-expanded={open} title={block.title}>
        <span className="tool-icon">{icon}</span><span className="tool-title">{block.title}</span><span className="tool-status">{status}</span><span className="tool-chev">{open ? "▾" : "▸"}</span>
      </button>
      {isSendFile && onOpenFile && sentPaths.length > 0 && block.status !== "error" && (
        <div className="send-file-chips">
          {sentPaths.map((p) => {
            const art = sessionArtifacts.find((a) => a.path.toLowerCase() === p.toLowerCase());
            const name = art?.name || fileBasename(p);
            const size = art ? ` · ${formatFileSize(art.size)}` : "";
            return (
              <button key={p} type="button" className="btn file-chip" onClick={() => onOpenFile(art?.path ?? p, name)}>
                📄 {name}{size}
              </button>
            );
          })}
        </div>
      )}
      {open && (
        <div className="tool-body">
          {filePath && onOpenFile && (
            <div className="file-chips" style={{ marginBottom: 6 }}>
              <button type="button" className="btn file-chip" onClick={() => onOpenFile(filePath)}>📄 预览 / 下载此文件</button>
            </div>
          )}
          {block.inputPreview && <><div className="fld">参数</div><pre className="code">{block.inputPreview}</pre></>}
          {block.resultPreview && <><div className="fld">结果</div><pre className="code">{block.resultPreview}</pre></>}
          {block.error && <div className="err-text">{block.error}</div>}
          {block.hasFull && !full && (
            <button type="button" className="btn" onClick={() => { void client.request({ type: "block.full", v: 1, reqId: newReqId(), sessionId, blockId: block.id }); }}>加载完整结果</button>
          )}
          {full && <><div className="fld">完整结果{full.truncated ? "（已截断）" : ""}</div><pre className="code">{full.content}</pre></>}
          {block.diff?.map((d) => <DiffView key={d.path} path={d.path} before={d.before} after={d.after} />)}
        </div>
      )}
    </div>
  );
}

function DiffView({ path, before, after }: { path: string; before: string; after: string }) {
  const parts = diffLines(before, after);
  return (
    <div className="diff">
      <div className="fld">{path}</div>
      <pre className="code diff-code">{parts.map((p, i) => (
        <span key={i} className={p.added ? "diff-add" : p.removed ? "diff-del" : ""}>{p.value}</span>
      ))}</pre>
    </div>
  );
}

export function SubagentBlock({ block, children, sessionId, client, onOpenFile }: {
  block: Extract<Block, { kind: "subagent" }>; children: Block[]; sessionId: string; client: HubClient; onOpenFile?: (path: string, name?: string) => void;
}) {
  // P18-S8：子任务默认折叠为一行：类型 · 步数 · 进行中时显示当前步骤；点按展开全部步骤与结论
  const [open, setOpen] = useState(false);
  const tools = children.filter((c): c is Extract<Block, { kind: "tool" }> => c.kind === "tool");
  const current = block.status === "running" ? ([...tools].reverse().find((t) => t.status === "running") ?? tools.at(-1)) : undefined;
  const summary = [block.agentType, tools.length ? `${tools.length} 步` : "", current ? `正在：${current.title}` : ""].filter(Boolean).join(" · ");
  return (
    <div className="blk blk-subagent">
      <button type="button" className="tool-head" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={`子任务${summary ? ` · ${summary}` : ""}`}>
        <span className="tool-icon">🤖</span><span className="tool-title">子任务{summary ? ` · ${summary}` : ""}</span>
        <span className="tool-status">{block.status === "running" ? "进行中" : "已完成"}</span><span className="tool-chev">{open ? "▾" : "▸"}</span>
      </button>
      {open && <div className="sub-children">{children.map((c) => <BlockView key={c.id} block={c} sessionId={sessionId} client={client} onOpenFile={onOpenFile} />)}
        {block.finalText && <div className="md"><ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>{block.finalText}</ReactMarkdown></div>}</div>}
    </div>
  );
}

export function SystemBlock({ block }: { block: Block }) {
  if (block.kind === "command") return <div className="blk blk-sys">⌘ /{block.name}{block.args ? ` ${block.args}` : ""}{block.output ? <pre className="code">{block.output}</pre> : null}</div>;
  if (block.kind === "notice") return <div className={`blk blk-sys lvl-${block.level}`}>{block.text}</div>;
  // P18-S11：思考摘要（命令行版显示为"… · summary"）
  if (block.kind === "thinking") return <div className="blk blk-thinking"><span className="thinking-text">{block.text}</span><span className="thinking-tag"> · 思考</span></div>;
  if (block.kind === "compact") return <div className="blk blk-sys">{block.phase === "start" ? "正在压缩上下文…" : "上下文已压缩"}</div>;
  if (block.kind === "decision") {
    return <div className="blk blk-sys">选择：{block.summary} · {decisionRecordLabel(block.status, block.by)}</div>;
  }
  return null;
}

export function StepGroupBlock({ blocks, sessionId, client, onOpenFile }: {
  blocks: StepBlock[]; sessionId: string; client: HubClient; onOpenFile?: (path: string, name?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [, tick] = useState(0);
  const hasRunning = blocks.some((b) => b.kind === "tool" && b.status === "running");
  useEffect(() => {
    if (!hasRunning) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [hasRunning]);
  const summary = summarizeStepGroup(blocks, Date.now());
  const icon = summary.status === "running" ? "◌" : summary.status === "error" ? "⚠" : "⚙";
  return (
    <div className={`blk blk-step-group st-${summary.status}`}>
      <button type="button" className="tool-head step-head" onClick={() => setOpen((o) => !o)} aria-expanded={open} title={summary.title}>
        <span className="tool-icon">{icon}</span>
        <span className="tool-title">{summary.title}</span>
        <span className="tool-status">{summary.statusText}</span>
        <span className="tool-chev">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="step-children">
          {blocks.map((b) => <BlockView key={b.id} block={b} sessionId={sessionId} client={client} onOpenFile={onOpenFile} />)}
        </div>
      )}
    </div>
  );
}

export function BlockView({ block, sessionId, client, onOpenFile }: {
  block: Block; sessionId: string; client: HubClient; onOpenFile?: (path: string, name?: string) => void;
}) {
  switch (block.kind) {
    case "user": return <UserBlock block={block} />;
    case "assistant": return <AssistantBlock block={block} sessionId={sessionId} onOpenFile={onOpenFile} />;
    case "tool": return <ToolBlock block={block} sessionId={sessionId} client={client} onOpenFile={onOpenFile} />;
    case "subagent": return <SubagentBlock block={block} children={[]} sessionId={sessionId} client={client} onOpenFile={onOpenFile} />;
    default: return <SystemBlock block={block} />;
  }
}
