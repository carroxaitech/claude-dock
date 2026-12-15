import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import type { SessionState } from "@claudedock/shared";
import type { HubClient } from "../lib/hub-client";
import { newReqId } from "../lib/hub-client";
import { navigate } from "../lib/router";
import { dirShortName, sessionDisplayTopic, stateLine } from "../lib/format";
import { buildTimelineItems, latestTasks, roundTarget, userItemIndices, type TimelineItem } from "../lib/timeline";
import { useStore } from "../state/store";
import { BlockView, StepGroupBlock, SubagentBlock } from "../components/blocks/blocks";
import DecisionDock from "../components/DecisionDock";
import FileDrawer from "../components/FileDrawer";
import FilePreviewModal, { type PreviewTarget } from "../components/FilePreviewModal";
import InputBar from "../components/InputBar";
import KeyboardPanel from "../components/KeyboardPanel";
import TerminalPane from "../components/TerminalPane";

function SubGroup({ item, sessionId, client, onOpenFile }: {
  item: Extract<TimelineItem, { type: "subagent-group" }>; sessionId: string; client: HubClient; onOpenFile?: (p: string, name?: string) => void;
}) {
  return <SubagentBlock block={item.block} children={item.children} sessionId={sessionId} client={client} onOpenFile={onOpenFile} />;
}

/** 跟随可见视口（iOS 键盘弹出时页面不缩短，需要按 visualViewport 调整高度；Android 用 interactive-widget 已自动缩短） */
function useVisualViewportHeight(): void {
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    if (!vv) return;
    const apply = () => {
      root.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
      root.style.setProperty("--vvtop", `${Math.round(vv.offsetTop)}px`);
    };
    apply();
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    return () => {
      vv.removeEventListener("resize", apply); vv.removeEventListener("scroll", apply);
      root.style.removeProperty("--vvh"); root.style.removeProperty("--vvtop");
    };
  }, []);
}

/**
 * 会话页（P18-S2/S3）：顶栏固定，中间区域单独滚动，底部输入栏贴底。
 * 终端模式：中间显示终端画面，底部换成键盘面板（输入法 / 快捷键 / 电脑键盘）。
 */
/** 时间线底部留白：最后一条与底部输入区之间留出间距，滚到底时内容完整可见（P18-S11） */
function TimelineFooter() { return <div style={{ height: 12 }} />; }
const VIRTUOSO_COMPONENTS = { Footer: TimelineFooter };

const ACTIVE_TICK_PHASES = new Set<SessionState["phase"]>(["starting", "thinking", "tool", "waiting_decision", "waiting_input", "compacting"]);

/** 独立状态计时组件：仅在需要跳秒的运行态内部每秒刷新，空闲/结束时不启定时器，避免整页重渲染 */
function SessionStateLine({ sessState }: { sessState: SessionState | undefined }) {
  const [, setTick] = useState(0);
  const shouldTick = Boolean(sessState && ACTIVE_TICK_PHASES.has(sessState.phase));
  useEffect(() => {
    if (!shouldTick) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [shouldTick]);
  return <span className="state-line">{sessState ? stateLine(sessState, Date.now()) : "…"}</span>;
}

export default function Session({ sessionId, client }: { sessionId: string; client: HubClient }) {
  const state = useStore();
  const summary = state.sessions[sessionId];
  const blocks = state.blocks[sessionId] ?? [];
  const items = useMemo(() => buildTimelineItems(blocks), [blocks]);
  const tasks = useMemo(() => latestTasks(blocks), [blocks]);
  const decisions = state.decisions[sessionId] ?? [];
  const artifacts = state.artifacts[sessionId] ?? [];
  const sessState = state.states[sessionId] ?? summary?.state;
  const [termOpen, setTermOpen] = useState(false);
  const [kbOpen, setKbOpen] = useState(true);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [previewFile, setPreviewFile] = useState<PreviewTarget | null>(null);
  const [extAttach, setExtAttach] = useState<Array<{ path: string; name: string; size: number; mime: string }>>([]);
  // P18-S11：贴底跟随。原本在最下方 → 内容变化（新消息、消息变长、键盘弹出）都保持在最下方；
  // 只有用户自己向上滚动才停止跟随；用户再滚回最下方即恢复。程序滚动不改变跟随状态。
  const stickRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const userScrollAtRef = useRef(0);
  const [scrollerEl, setScrollerEl] = useState<HTMLElement | null>(null);
  const [seenCount, setSeenCount] = useState(items.length);
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const visibleStartRef = useRef(0);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const bottomLoopRef = useRef(0);
  useVisualViewportHeight();

  const handleOpenFile = useCallback((p: string, n?: string) => {
    setPreviewFile({ path: p, ...(n ? { name: n } : {}) });
  }, []);
  useEffect(() => { if (atBottom) setSeenCount(items.length); }, [atBottom, items.length]);
  const setStick = (v: boolean) => { stickRef.current = v; setAtBottom(v); };
  const pinBottom = () => { const el = scrollerRef.current; if (el && stickRef.current) el.scrollTop = el.scrollHeight; };
  useEffect(() => {
    const el = scrollerEl;
    if (!el) return;
    const markUser = () => { userScrollAtRef.current = Date.now(); };
    const onScroll = () => {
      if (Date.now() - userScrollAtRef.current > 1200) return; // 程序滚动（含跟随本身）不改变跟随状态
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      const s = dist < 48;
      if (s !== stickRef.current) setStick(s);
    };
    const opts = { passive: true } as AddEventListenerOptions;
    for (const ev of ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"]) el.addEventListener(ev, markUser, opts);
    el.addEventListener("scroll", onScroll, opts);
    // 区域尺寸变化（键盘弹出、底部面板切换）时保持贴底
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => { if (stickRef.current) requestAnimationFrame(pinBottom); }) : null;
    ro?.observe(el);
    return () => {
      for (const ev of ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"]) el.removeEventListener(ev, markUser);
      el.removeEventListener("scroll", onScroll);
      ro?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollerEl]);
  useEffect(() => { if (decisions.some((d) => d.viaTerminal)) { setTermOpen(true); setKbOpen(true); } }, [decisions]);

  const newCount = Math.max(0, items.length - seenCount);
  const userIdx = useMemo(() => userItemIndices(items), [items]);

  // 上一轮 / 下一轮：以当前可视区域的第一项为基准，跳到它之前 / 之后最近的用户块
  function jumpRound(dir: 1 | -1) {
    bottomLoopRef.current++; // 取消尚未结束的"推到底部"
    const target = roundTarget(userIdx, visibleStartRef.current, dir);
    if (target === "bottom") { scrollToBottom(); return; }
    if (target !== null) { setStick(false); virtuosoRef.current?.scrollToIndex({ index: target, align: "start", behavior: "smooth" }); }
  }
  function scrollToTop() {
    bottomLoopRef.current++;
    setStick(false);
    virtuosoRef.current?.scrollToIndex({ index: 0, align: "start", behavior: "auto" });
  }

  // 跳到底部：虚拟列表对未渲染条目的高度只是估算，平滑滚动会停在中途；直接跳转并在下一帧再确认一次
  function scrollToBottom() {
    setStick(true);
    virtuosoRef.current?.scrollToIndex({ index: "LAST", align: "end", behavior: "auto" });
    // 连续几帧把滚动容器推到最底：最后几条测量出真实高度后列表会变长
    let n = 0;
    const token = ++bottomLoopRef.current;
    const step = () => {
      if (token !== bottomLoopRef.current) return; // 用户又做了别的跳转，停止
      const el = scrollerRef.current;
      if (el) el.scrollTop = el.scrollHeight;
      if (++n < 12) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  const [closing, setClosing] = useState(false);
  async function closeSession() {
    if (closing || !window.confirm("结束该会话？电脑窗口将关闭。")) return;
    setClosing(true);
    const r = await client.request({ type: "session.close", v: 1, reqId: newReqId(), sessionId });
    setClosing(false);
    if (r.ok) navigate("/");
    else window.alert(r.message ?? "关闭请求未确认，请检查会话状态。");
  }

  const displayTopic = sessionDisplayTopic(summary, blocks);
  const headTitle = displayTopic ?? dirShortName(summary?.cwd) ?? summary?.title ?? sessionId.slice(0, 8);
  const shortId = sessionId.slice(0, 6);

  return (
    <main className="app-session session-page">
      <header className="session-head">
        <div className="head-row">
          <button type="button" className="icon-btn head-back" aria-label="← 返回" onClick={() => navigate("/")}>←</button>
          <span className="session-title" title={displayTopic ?? summary?.title ?? sessionId}>{headTitle}</span>
          <button type="button" className="btn head-btn" disabled={!state.deviceOnline} onClick={() => setFilesOpen(true)}>
            文件{artifacts.length > 0 ? `(${artifacts.length})` : ""}
          </button>
          <button type="button" className={termOpen ? "btn btn-primary head-btn" : "btn head-btn"} onClick={() => { setTermOpen((o) => !o); setKbOpen(true); }}>{termOpen ? "对话" : "终端"}</button>
          <button type="button" className="btn btn-danger head-btn" aria-label="结束会话" disabled={closing} onClick={() => void closeSession()}>{closing ? "关闭中…" : "结束"}</button>
        </div>
        <div className="head-sub">
          <SessionStateLine sessState={sessState} />
          {summary?.model && <span className="head-meta">· {summary.model}</span>}
          {summary?.cwd && <span className="head-meta">· {dirShortName(summary.cwd)}</span>}
          <span className="head-meta head-id">#{shortId}</span>
        </div>
        {!state.deviceOnline && <div className="offline-banner muted" role="status">电脑离线，显示本地缓存</div>}
      </header>

      <div className="session-main">
        {termOpen ? (
          <TerminalPane sessionId={sessionId} client={client} />
        ) : (
          <>
            {tasks && (
              <section className="tasks-pin">
                <button type="button" className="tool-head" onClick={() => setTasksOpen((o) => !o)} aria-expanded={tasksOpen}>
                  <span className="tool-title">☑ 任务 {tasks.items.filter((i) => i.status === "completed").length}/{tasks.items.length}{(() => { const cur = tasks.items.find((i) => i.status === "in_progress"); return cur ? ` · 正在：${cur.text}` : ""; })()}</span><span className="tool-chev">{tasksOpen ? "▾" : "▸"}</span>
                </button>
                {tasksOpen && <ul className="tasks-list">{tasks.items.map((i) => <li key={i.id} className={`task-${i.status}`}>{i.status === "completed" ? "✓ " : i.status === "in_progress" ? "◌ " : "○ "}{i.text}</li>)}</ul>}
              </section>
            )}
            <div className="timeline-wrap">
              <Virtuoso ref={virtuosoRef} className="timeline" data={items}
                followOutput={() => (stickRef.current ? "auto" : false)}
                totalListHeightChanged={() => { if (stickRef.current) requestAnimationFrame(pinBottom); }}
                components={VIRTUOSO_COMPONENTS}
                rangeChanged={(r) => { visibleStartRef.current = r.startIndex; }}
                scrollerRef={(el) => { const h = el instanceof HTMLElement ? el : null; scrollerRef.current = h; setScrollerEl(h); }}
                itemContent={(_, item) => <div className="timeline-item">{item.type === "subagent-group"
                  ? <SubGroup item={item} sessionId={sessionId} client={client} onOpenFile={handleOpenFile} />
                  : item.type === "step-group"
                    ? <StepGroupBlock key={item.id} blocks={item.blocks} sessionId={sessionId} client={client} onOpenFile={handleOpenFile} />
                    : <BlockView block={item.block} sessionId={sessionId} client={client} onOpenFile={handleOpenFile} />}</div>} />
              <div className="round-nav">
                <button type="button" className="round-btn" aria-label="回到顶部" onClick={scrollToTop}>⤒</button>
                <button type="button" className="round-btn" aria-label="上一轮" onClick={() => jumpRound(-1)}>↑</button>
                <button type="button" className="round-btn" aria-label="下一轮" onClick={() => jumpRound(1)}>↓</button>
                <button type="button" className="round-btn" aria-label="回到底部" onClick={scrollToBottom}>⤓</button>
              </div>
              {!atBottom && newCount > 0 && (
                <button type="button" className="btn btn-primary new-btn" onClick={scrollToBottom}>↓ {newCount} 条新内容</button>
              )}
            </div>
          </>
        )}
      </div>

      <footer className="session-foot">
        <DecisionDock sessionId={sessionId} decisions={decisions} client={client} onOpenTerminal={() => { setTermOpen(true); setKbOpen(true); }} />
        {termOpen
          ? (kbOpen
            ? <KeyboardPanel key="kb-terminal" sessionId={sessionId} client={client} onClose={() => setKbOpen(false)} />
            : <div className="kb-collapsed"><button type="button" className="btn" onClick={() => setKbOpen(true)}>⌨ 键盘</button><button type="button" className="btn" onClick={() => setTermOpen(false)}>返回对话</button></div>)
          : <KeyboardPanel key="kb-chat" sessionId={sessionId} client={client}
              ime={<InputBar sessionId={sessionId} client={client}
                externalAttachments={extAttach}
                onConsumeExternal={() => setExtAttach([])}
                onSlashCommand={() => { setTermOpen(true); setKbOpen(true); }} />} />}
      </footer>

      {filesOpen && (
        <FileDrawer sessionId={sessionId} client={client} onClose={() => setFilesOpen(false)}
          onAttachPath={(ref) => setExtAttach((prev) => [...prev, ref])} />
      )}
      {previewFile && (
        <FilePreviewModal target={previewFile} sessionId={sessionId} client={client} onClose={() => setPreviewFile(null)}
          onAttachPath={(ref) => setExtAttach((prev) => [...prev, ref])} />
      )}
    </main>
  );
}
