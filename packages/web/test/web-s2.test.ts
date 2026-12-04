import { describe, expect, test } from "bun:test";
import type { Block } from "@claudedock/shared";
import { computeTermSize, formatDuration, stateLine } from "../src/lib/format";
import { buildTimelineItems, latestTasks, summarizeStepGroup, userItemIndices, type StepBlock } from "../src/lib/timeline";

const user = (id: string, order: number): Block => ({ id, seq: order + 1, order, ts: 0, kind: "user", text: "x", origin: "phone" });
const tool = (id: string, order: number, agentId?: string): Block => ({ id, seq: order + 1, order, ts: 0, kind: "tool", toolUseId: id, name: "Bash", category: "shell", title: id, inputPreview: "", status: "ok", startedAt: 0, hasFull: false, ...(agentId ? { agentId } : {}) });

describe("format", () => {
  test("时长与状态行", () => {
    expect(formatDuration(5000)).toBe("5s");
    expect(formatDuration(65000)).toBe("1m 5s");
    expect(formatDuration(3661000)).toBe("1h 1m");
    expect(stateLine({ phase: "thinking", since: 0, activeTools: 0 }, 5000)).toBe("思考中 · 5s");
    expect(stateLine({ phase: "tool", since: 0, label: "MCP · demo · wait", activeTools: 1 }, 12000)).toContain("demo · wait");
    expect(stateLine({ phase: "tool", since: 0, label: "x", activeTools: 3 }, 0)).toContain("3 个工具");
    expect(stateLine({ phase: "waiting_decision", since: 0, activeTools: 0 }, 3000)).toContain("等待你确认");
    expect(stateLine({ phase: "idle", since: 0, activeTools: 0 }, 999999)).toBe("空闲");
  });
  test("终端尺寸 40..100 / 12..50", () => {
    const s = computeTermSize(360, 400);
    expect(s.cols).toBeGreaterThanOrEqual(40); expect(s.cols).toBeLessThanOrEqual(100);
    expect(s.rows).toBe(21); // P18-S9：目标字号 13px，行高 18.2px
    expect(computeTermSize(100, 100)).toEqual({ cols: 40, rows: 12 });
    expect(computeTermSize(5000, 5000)).toEqual({ cols: 100, rows: 50 });
  });
});

describe("timeline 分组", () => {
  test("tasks 不进列表、子代理工具归组、user 下标", () => {
    const blocks: Block[] = [
      user("u1", 0),
      { id: "sa", seq: 2, order: 1, ts: 0, kind: "subagent", agentId: "a1", status: "done", startedAt: 0 },
      tool("t1", 2, "a1"), tool("t2", 3),
      { id: "tk", seq: 5, order: 4, ts: 0, kind: "tasks", items: [{ id: "1", text: "x", status: "pending" }] },
      user("u2", 5),
    ];
    const items = buildTimelineItems(blocks);
    expect(items.map((i) => i.type)).toEqual(["block", "subagent-group", "block", "block"]);
    const grp = items[1];
    expect(grp?.type === "subagent-group" && grp.children.map((c) => c.id)).toEqual(["t1"]);
    expect(latestTasks(blocks)?.id).toBe("tk");
    expect(userItemIndices(items)).toEqual([0, 3]);
    expect(latestTasks([user("u", 0)])).toBeNull();
  });

  test("连续分析穿插多轮回复：相邻 >=2 个工具/思考合并为 step-group，单工具不套娃，阶段回复全保留", () => {
    const mkTool = (id: string, order: number, category: Extract<Block, { kind: "tool" }>["category"], status: "running" | "ok" | "error" | "denied" = "ok", title = id): Extract<Block, { kind: "tool" }> => ({
      id, seq: order + 1, order, ts: order * 1000, kind: "tool", toolUseId: id, name: id,
      category, title, inputPreview: "", status, startedAt: 1000, endedAt: status === "running" ? undefined : 2000, durationMs: 1000, hasFull: false,
    });
    const mkAssist = (id: string, order: number, final = false): Block => ({
      id, seq: order + 1, order, ts: order * 1000, kind: "assistant", markdown: id, final,
    });
    const mkThink = (id: string, order: number): Extract<Block, { kind: "thinking" }> => ({
      id, seq: order + 1, order, ts: order * 1000, kind: "thinking", text: "分析中",
    });

    const blocks: Block[] = [
      user("u1", 0),
      mkTool("r1", 1, "file"), mkTool("r2", 2, "file"), mkTool("r3", 3, "file"),
      mkAssist("stage1", 4, false),
      mkThink("th1", 5), mkTool("s1", 6, "search"), mkTool("s2", 7, "search"), mkTool("sh1", 8, "shell"),
      mkAssist("stage2", 9, false),
      mkTool("m1", 10, "mcp"),
      mkAssist("final", 11, true),
    ];

    const items = buildTimelineItems(blocks);
    expect(items.map((i) => i.type)).toEqual(["block", "step-group", "block", "step-group", "block", "block", "block"]);

    const g1 = items[1]!;
    expect(g1.type).toBe("step-group");
    if (g1.type === "step-group") {
      const sum1 = summarizeStepGroup(g1.blocks);
      expect(sum1.status).toBe("ok");
      expect(sum1.title).toContain("已执行 3 步");
      expect(sum1.title).toContain("文件×3");
    }

    const g2 = items[3]!;
    expect(g2.type).toBe("step-group");
    if (g2.type === "step-group") {
      const sum2 = summarizeStepGroup(g2.blocks);
      expect(sum2.title).toContain("已执行 3 步");
      expect(sum2.title).toContain("搜索×2、命令×1");
      expect(sum2.title).toContain("含思考");
    }

    // 进行中 & 失败状态摘要
    const runningSteps: StepBlock[] = [mkTool("a", 1, "file", "ok"), mkTool("b", 2, "mcp", "running", "jira.search")];
    const sumRun = summarizeStepGroup(runningSteps, 6000);
    expect(sumRun.status).toBe("running");
    expect(sumRun.title).toContain("1/2");
    expect(sumRun.title).toContain("jira.search");

    const errSteps: StepBlock[] = [mkTool("a", 1, "file", "ok"), mkTool("b", 2, "shell", "error")];
    const sumErr = summarizeStepGroup(errSteps);
    expect(sumErr.status).toBe("error");
    expect(sumErr.statusText).toContain("1 失败");
  });
});
