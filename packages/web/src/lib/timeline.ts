import type { Block } from "@claudedock/shared";
import { formatDuration } from "./format";

export type StepBlock = Extract<Block, { kind: "tool" | "thinking" }>;

export type TimelineItem =
  | { type: "block"; block: Block }
  | { type: "subagent-group"; block: Extract<Block, { kind: "subagent" }>; children: Block[] }
  | { type: "step-group"; id: string; blocks: StepBlock[] };

const CAT_LABEL: Record<string, string> = {
  file: "文件",
  search: "搜索",
  shell: "命令",
  mcp: "MCP",
  web: "网页",
  agent: "子任务",
  task: "任务",
  other: "工具",
};

export interface StepGroupSummary {
  status: "running" | "error" | "ok";
  title: string;
  statusText: string;
  toolCount: number;
  thinkingCount: number;
  failedCount: number;
}

/** 纯函数：将连续的 tool / thinking 块汇总为单行摘要 */
export function summarizeStepGroup(blocks: StepBlock[], now = Date.now()): StepGroupSummary {
  const tools = blocks.filter((b): b is Extract<Block, { kind: "tool" }> => b.kind === "tool");
  const thinkingCount = blocks.length - tools.length;
  const running = tools.filter((t) => t.status === "running");
  const failed = tools.filter((t) => t.status === "error" || t.status === "denied");
  const doneCount = tools.length - running.length;

  if (running.length > 0) {
    const cur = running[running.length - 1]!;
    const curLabel = cur.title || cur.name;
    const progress = tools.length > 1 ? `（${doneCount}/${tools.length}）` : "";
    return {
      status: "running",
      title: `执行中${progress} · ${curLabel}`,
      statusText: `◌ ${formatDuration(Math.max(0, now - cur.startedAt))}`,
      toolCount: tools.length,
      thinkingCount,
      failedCount: failed.length,
    };
  }

  if (tools.length === 0) {
    return {
      status: "ok",
      title: `思考过程（${thinkingCount} 段）`,
      statusText: "✓",
      toolCount: 0,
      thinkingCount,
      failedCount: 0,
    };
  }

  const catCounts = new Map<string, number>();
  let minStart = Infinity;
  let maxEnd = 0;
  let sumDur = 0;
  for (const t of tools) {
    const label = CAT_LABEL[t.category] ?? "工具";
    catCounts.set(label, (catCounts.get(label) ?? 0) + 1);
    if (t.startedAt < minStart) minStart = t.startedAt;
    if (t.endedAt !== undefined && t.endedAt > maxEnd) maxEnd = t.endedAt;
    if (t.durationMs !== undefined) sumDur += t.durationMs;
  }
  const catSummary = [...catCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([k, n]) => `${k}×${n}`)
    .join("、");
  const spanMs = maxEnd > minStart && Number.isFinite(minStart) ? maxEnd - minStart : sumDur;
  const parts = [catSummary, thinkingCount > 0 ? "含思考" : ""].filter(Boolean).join(" · ");
  const title = `已执行 ${tools.length} 步${parts ? `（${parts}）` : ""}`;
  const statusText = failed.length > 0
    ? `⚠ ${failed.length} 失败`
    : `✓ ${formatDuration(Math.max(0, spanMs))}`;

  return {
    status: failed.length > 0 ? "error" : "ok",
    title,
    statusText,
    toolCount: tools.length,
    thinkingCount,
    failedCount: failed.length,
  };
}

/** 判断是否为发送文件工具（保留在顶层展示，不被折叠进 step-group，方便一键点开预览/下载） */
export function isSendFileTool(b: Block): boolean {
  return b.kind === "tool" && (b.name === "mcp__claudedock__send_file" || b.name === "send_file");
}

/**
 * 纯函数：时间线分组。
 * - tasks 块不进列表（顶部固定区单独显示最新一块）；
 * - 带 agentId 的 tool 块归入对应 subagent 分组，不在顶层重复显示；
 * - 无对应 subagent 块的 agentId 工具块仍顶层显示，避免丢失；
 * - 顶层相邻连续 ≥2 个 tool / thinking 块自动合并为 1 个 step-group（省手机正文空间），
 *   send_file 工具、阶段性 assistant 文本、最终回复、user 与 subagent-group 均完整保留在顶层。
 */
export function buildTimelineItems(blocks: Block[]): TimelineItem[] {
  const subIds = new Set<string>();
  for (const b of blocks) if (b.kind === "subagent") subIds.add(b.agentId);
  const childrenOf = new Map<string, Block[]>();
  for (const b of blocks) {
    if (b.kind === "tool" && b.agentId && subIds.has(b.agentId)) {
      const list = childrenOf.get(b.agentId) ?? [];
      list.push(b); childrenOf.set(b.agentId, list);
    }
  }
  const items: TimelineItem[] = [];
  let pendingSteps: StepBlock[] = [];
  const flushSteps = () => {
    if (pendingSteps.length >= 2) {
      items.push({ type: "step-group", id: `sg-${pendingSteps[0]!.id}`, blocks: pendingSteps });
    } else if (pendingSteps.length === 1) {
      items.push({ type: "block", block: pendingSteps[0]! });
    }
    pendingSteps = [];
  };

  for (const b of blocks) {
    if (b.kind === "tasks") continue;
    if (b.kind === "tool" && b.agentId && subIds.has(b.agentId)) continue;
    if ((b.kind === "tool" || b.kind === "thinking") && !isSendFileTool(b)) {
      pendingSteps.push(b);
      continue;
    }
    flushSteps();
    if (b.kind === "subagent") items.push({ type: "subagent-group", block: b, children: childrenOf.get(b.agentId) ?? [] });
    else items.push({ type: "block", block: b });
  }
  flushSteps();
  return items;
}

/** 纯函数：最新 tasks 块（无则 null）。 */
export function latestTasks(blocks: Block[]): Extract<Block, { kind: "tasks" }> | null {
  let found: Extract<Block, { kind: "tasks" }> | null = null;
  for (const b of blocks) if (b.kind === "tasks") found = b;
  return found;
}

/**
 * 纯函数：上一轮 / 下一轮的目标下标。以当前可视区域第一项 visibleStart 为基准：
 * 上一轮 = 在它之前最近的用户块（没有则第一个用户块）；下一轮 = 在它之后最近的用户块（没有则回到底部）。
 */
export function roundTarget(userIdx: number[], visibleStart: number, dir: 1 | -1): number | "bottom" | null {
  if (!userIdx.length) return dir === 1 ? "bottom" : null;
  if (dir === -1) {
    const before = userIdx.filter((i) => i < visibleStart);
    return before.length ? before[before.length - 1]! : userIdx[0]!;
  }
  const after = userIdx.find((i) => i > visibleStart);
  return after ?? "bottom";
}

/** 纯函数：user 块在 items 中的下标列表（上一轮/下一轮定位）。 */
export function userItemIndices(items: TimelineItem[]): number[] {
  const out: number[] = [];
  items.forEach((it, i) => { if (it.type === "block" && it.block.kind === "user") out.push(i); });
  return out;
}
