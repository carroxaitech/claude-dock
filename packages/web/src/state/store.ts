import { useSyncExternalStore } from "react";
import type { AgentMsg, ArtifactItem, Block, Decision, SessionState, SessionSummary, TerminalFrame } from "@claudedock/shared";

export type ConnStatus = "idle" | "connecting" | "open" | "closed" | "error";
export interface DeviceInfo { name: string; workDirs: string[]; allowAnyDir: boolean; linkedDirs?: string[] }
export interface ClosedNote { outcome: string; by: string; at: number; sessionId?: string; title?: string }

export interface WebState {
  conn: ConnStatus;
  deviceId: string | null;
  browserId: string | null;
  deviceOnline: boolean;
  /** 只来自凭据问题：未配对、1008 关闭（token 无效或已轮换）、有 k 却解密失败 */
  authError: string | null;
  /** 非阻塞的最近错误（Hub error 帧等），不影响页面使用 */
  lastError: string | null;
  device: DeviceInfo | null;
  sessions: Record<string, SessionSummary>;
  sessionOrder: string[];
  blocks: Record<string, Block[]>;
  lastSeq: Record<string, number>;
  states: Record<string, SessionState>;
  decisions: Record<string, Decision[]>;
  closedNotes: Record<string, ClosedNote>;
  terminalFrames: Record<string, TerminalFrame>;
  terminalStatus: Record<string, { open: boolean; narrow: boolean; cols: number; rows: number }>;
  fullResults: Record<string, { content: string; truncated: boolean }>;
  artifacts: Record<string, ArtifactItem[]>;
}

export const initialState: WebState = {
  conn: "idle", deviceId: null, browserId: null, deviceOnline: false, authError: null, lastError: null,
  device: null, sessions: {}, sessionOrder: [], blocks: {}, lastSeq: {}, states: {},
  decisions: {}, closedNotes: {}, terminalFrames: {}, terminalStatus: {}, fullResults: {}, artifacts: {},
};

/** 纯函数：合并会话产物清单（按路径不区分大小写去重，按修改时间倒序） */
export function mergeArtifacts(existing: ArtifactItem[], incoming: ArtifactItem[], reset: boolean): ArtifactItem[] {
  const byPath = new Map<string, ArtifactItem>();
  if (!reset) for (const a of existing) byPath.set(a.path.toLowerCase(), a);
  for (const a of incoming) byPath.set(a.path.toLowerCase(), a);
  return [...byPath.values()].sort((a, b) => b.mtime - a.mtime);
}

/** 纯函数：按 id 合并块，同 id 取 seq 更大者，按 order 再按 seq 排序。reset=true 时以 incoming 为全量。 */
export function mergeBlocks(existing: Block[], incoming: Block[], reset: boolean): Block[] {
  const byId = new Map<string, Block>();
  if (!reset) for (const b of existing) byId.set(b.id, b);
  for (const b of incoming) {
    const prev = byId.get(b.id);
    if (!prev || b.seq >= prev.seq) byId.set(b.id, b);
  }
  return [...byId.values()].sort((a, b) => a.order - b.order || a.seq - b.seq);
}

/** 纯函数：lastSeq = 块中最大 seq，无块为 0。 */
export function computeLastSeq(blocks: Block[]): number {
  let max = 0;
  for (const b of blocks) if (b.seq > max) max = b.seq;
  return max;
}

export function knownFromBlocks(blocks: Record<string, Block[]>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [sid, list] of Object.entries(blocks)) {
    const s = computeLastSeq(list);
    if (s > 0) out[sid] = s;
  }
  return out;
}

/** 纯函数：把一条 AgentMsg 应用到状态，返回新状态。 */
export function applyAgentMsg(state: WebState, msg: AgentMsg): WebState {
  switch (msg.type) {
    case "snapshot": {
      // 快照是在线会话列表的唯一依据：快照里没有的会话（离线期间已结束）从列表移除
      const sessions: Record<string, SessionSummary> = {};
      const states: Record<string, SessionState> = {};
      for (const s of msg.sessions) { sessions[s.sessionId] = s; states[s.sessionId] = s.state; }
      const live = new Set(msg.sessions.map((s) => s.sessionId));
      const kept = state.sessionOrder.filter((id) => live.has(id));
      const decisions: Record<string, Decision[]> = {};
      for (const [sid, list] of Object.entries(state.decisions)) if (live.has(sid)) decisions[sid] = list;
      return {
        ...state, device: msg.device, deviceOnline: true,
        sessions,
        sessionOrder: [...new Set([...kept, ...msg.sessions.map((s) => s.sessionId)])],
        states,
        decisions,
      };
    }
    case "session.upsert": {
      const s = msg.session;
      return {
        ...state,
        sessions: { ...state.sessions, [s.sessionId]: s },
        sessionOrder: state.sessionOrder.includes(s.sessionId) ? state.sessionOrder : [...state.sessionOrder, s.sessionId],
        states: { ...state.states, [s.sessionId]: s.state },
      };
    }
    case "session.removed": {
      const sessions = { ...state.sessions }; delete sessions[msg.sessionId];
      const decisions = { ...state.decisions }; delete decisions[msg.sessionId];
      return { ...state, sessions, sessionOrder: state.sessionOrder.filter((x) => x !== msg.sessionId), decisions };
    }
    case "blocks": {
      const merged = mergeBlocks(state.blocks[msg.sessionId] ?? [], msg.blocks, msg.reset);
      return { ...state, blocks: { ...state.blocks, [msg.sessionId]: merged }, lastSeq: { ...state.lastSeq, [msg.sessionId]: computeLastSeq(merged) } };
    }
    case "state": {
      const cur = state.sessions[msg.sessionId];
      const sessions = cur ? { ...state.sessions, [msg.sessionId]: { ...cur, state: msg.state } } : state.sessions;
      return { ...state, sessions, states: { ...state.states, [msg.sessionId]: msg.state } };
    }
    case "decision.open": {
      const list = (state.decisions[msg.sessionId] ?? []).filter((d) => d.decisionId !== msg.decision.decisionId);
      list.push(msg.decision); list.sort((a, b) => a.createdAt - b.createdAt);
      return { ...state, decisions: { ...state.decisions, [msg.sessionId]: list } };
    }
    case "decision.pending": {
      // 权威清单：直接替换（重连后清掉离线期间已被处理的卡片，P18-S6）
      const list = [...msg.decisions].sort((a, b) => a.createdAt - b.createdAt);
      return { ...state, decisions: { ...state.decisions, [msg.sessionId]: list } };
    }
    case "decision.closed": {
      const all = state.decisions[msg.sessionId] ?? [];
      const closed = all.find((d) => d.decisionId === msg.decisionId);
      const list = all.filter((d) => d.decisionId !== msg.decisionId);
      return {
        ...state,
        decisions: { ...state.decisions, [msg.sessionId]: list },
        closedNotes: {
          ...state.closedNotes,
          [msg.decisionId]: { outcome: msg.outcome, by: msg.by, at: Date.now(), sessionId: msg.sessionId, ...(closed ? { title: closed.title } : {}) },
        },
      };
    }
    case "terminal.frame": {
      // 与旧 LiveTerminal 一致：baseFrameId=0 为全量，否则按行合并到上一帧
      const incoming = msg as TerminalFrame;
      const prev = state.terminalFrames[msg.sessionId];
      const dense = (rows: number, updates: TerminalFrame["lines"], base?: TerminalFrame["lines"]): TerminalFrame["lines"] => {
        const byRow = new Map<number, TerminalFrame["lines"][number]["cells"]>();
        if (base) for (const l of base) byRow.set(l.row, l.cells);
        for (const l of updates) byRow.set(l.row, l.cells);
        return Array.from({ length: rows }, (_, row) => ({ row, cells: byRow.get(row) ?? [] }));
      };
      let lines: TerminalFrame["lines"];
      if (incoming.baseFrameId === 0) {
        lines = dense(incoming.rows, incoming.lines);
      } else if (
        prev
        && prev.epoch === incoming.epoch
        && prev.cols === incoming.cols
        && prev.rows === incoming.rows
        && (prev.frameId === incoming.baseFrameId || prev.baseFrameId === 0)
      ) {
        lines = dense(incoming.rows, incoming.lines, prev.lines);
      } else {
        // 缺基帧时尽力合并，避免画面空白
        lines = dense(incoming.rows, incoming.lines, prev?.lines);
      }
      const merged: TerminalFrame = { ...incoming, lines, baseFrameId: 0 };
      return { ...state, terminalFrames: { ...state.terminalFrames, [msg.sessionId]: merged } };
    }
    case "terminal.status":
      return { ...state, terminalStatus: { ...state.terminalStatus, [msg.sessionId]: { open: msg.open, narrow: msg.narrow, cols: msg.cols, rows: msg.rows } } };
    case "block.full.result":
      return { ...state, fullResults: { ...state.fullResults, [`${msg.sessionId}:${msg.blockId}`]: { content: msg.content, truncated: msg.truncated } } };
    case "artifacts":
      return { ...state, artifacts: { ...state.artifacts, [msg.sessionId]: mergeArtifacts(state.artifacts[msg.sessionId] ?? [], msg.items, msg.reset) } };
    case "ack":
      return state;
    default:
      return state;
  }
}

/** 会话摘要缓存（localStorage），用于电脑离线时显示会话列表 */
export const SESSION_CACHE_KEY = "cd.sessions";
export interface SessionCache { device: DeviceInfo | null; sessions: Record<string, SessionSummary>; sessionOrder: string[] }

/** 纯函数：从状态生成会话摘要缓存的 JSON 文本。 */
export function serializeSessionCache(state: Pick<WebState, "device" | "sessions" | "sessionOrder">): string {
  return JSON.stringify({ device: state.device, sessions: state.sessions, sessionOrder: state.sessionOrder } satisfies SessionCache);
}

/** 纯函数：解析会话摘要缓存；格式不对时返回 null。 */
export function parseSessionCache(raw: string | null): SessionCache | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<SessionCache>;
    if (!v || typeof v !== "object" || !v.sessions || typeof v.sessions !== "object" || !Array.isArray(v.sessionOrder)) return null;
    const sessionOrder = v.sessionOrder.filter((id): id is string => typeof id === "string" && !!v.sessions![id]);
    return { device: v.device ?? null, sessions: v.sessions as Record<string, SessionSummary>, sessionOrder };
  } catch { return null; }
}

type Listener = () => void;

export class WebStore {
  private state: WebState = initialState;
  private listeners = new Set<Listener>();
  getSnapshot = (): WebState => this.state;
  subscribe = (fn: Listener): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private emit(): void { for (const fn of [...this.listeners]) fn(); }
  set(patch: Partial<WebState>): void { this.state = { ...this.state, ...patch }; this.emit(); }
  apply(msg: AgentMsg): void { const n = applyAgentMsg(this.state, msg); if (n !== this.state) { this.state = n; this.emit(); } }
  /** 用缓存的会话摘要种子化（电脑离线时首页仍可进入会话查看缓存块）；已收到快照时不覆盖。 */
  seedSessions(cache: SessionCache): void {
    if (this.state.sessionOrder.length || this.state.device) return;
    const states: Record<string, SessionState> = { ...this.state.states };
    for (const s of Object.values(cache.sessions)) states[s.sessionId] = s.state;
    this.state = { ...this.state, device: cache.device, sessions: { ...cache.sessions }, sessionOrder: [...cache.sessionOrder], states };
    this.emit();
  }
  /** 用缓存块种子化（离线查看 + hello known），不覆盖已有更新数据。 */
  seedBlocks(sessionId: string, blocks: Block[]): void {
    const merged = mergeBlocks(blocks, this.state.blocks[sessionId] ?? [], false);
    this.state = { ...this.state, blocks: { ...this.state.blocks, [sessionId]: merged }, lastSeq: { ...this.state.lastSeq, [sessionId]: computeLastSeq(merged) } };
    this.emit();
  }
}

export const store = new WebStore();

export function useStore(): WebState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
