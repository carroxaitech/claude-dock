import { describe, expect, test } from "bun:test";
import { applyAgentMsg, initialState, mergeArtifacts } from "../src/state/store";
import { cleanTopic, sessionDisplayTopic } from "../src/lib/format";
import { buildTimelineItems, isSendFileTool } from "../src/lib/timeline";
import { extractSendFilePaths } from "../src/components/blocks/blocks";
import {
  DEFAULT_UPLOAD_INSTRUCTION, formatFileSize, formatUploadPromptText,
  isImageFile, isMarkdownFile, isTextPreviewable,
} from "../src/lib/file-transfer";

describe("R12 Web 产物状态与文件工具函数", () => {
  test("mergeArtifacts 与 applyAgentMsg 按路径去重并按时间倒序排列", () => {
    const a1 = {
      path: "D:\\Work\\a.md", name: "a.md", dir: "D:\\Work", dirLabel: "Work",
      ext: ".md", size: 100, mtime: 1000, action: "created" as const, scope: "linked" as const, exists: true,
    };
    const a2 = {
      path: "D:\\Ext\\b.png", name: "b.png", dir: "D:\\Ext", dirLabel: "Ext",
      ext: ".png", size: 2048, mtime: 2000, action: "mentioned" as const, scope: "external" as const, exists: true,
    };
    const a1Updated = { ...a1, size: 500, mtime: 3000 };

    const s1 = applyAgentMsg(initialState, { type: "artifacts", v: 1, sessionId: "s1", reset: false, items: [a1, a2] });
    expect(s1.artifacts["s1"]?.map((x) => x.name)).toEqual(["b.png", "a.md"]);

    const s2 = applyAgentMsg(s1, { type: "artifacts", v: 1, sessionId: "s1", reset: false, items: [a1Updated] });
    expect(s2.artifacts["s1"]?.map((x) => x.name)).toEqual(["a.md", "b.png"]);
    expect(s2.artifacts["s1"]?.[0]?.size).toBe(500);

    const resetList = mergeArtifacts(s2.artifacts["s1"] ?? [], [a2], true);
    expect(resetList.map((x) => x.name)).toEqual(["b.png"]);
  });

  test("文件预览类型判断与上传提示格式化", () => {
    expect(isMarkdownFile("report.MD")).toBe(true);
    expect(isTextPreviewable("app.tsx")).toBe(true);
    expect(isImageFile("shot.webp")).toBe(true);
    expect(isTextPreviewable("archive.zip")).toBe(false);
    expect(formatFileSize(1536)).toBe("1.5 KB");

    const promptDefault = formatUploadPromptText([{ path: "D:\\up\\a.png", size: 1024, mime: "image/png" }]);
    expect(promptDefault).toContain("D:\\up\\a.png");
    expect(promptDefault).toContain(DEFAULT_UPLOAD_INSTRUCTION);

    const promptCustom = formatUploadPromptText([{ path: "D:\\up\\a.md", size: 512, mime: "text/markdown" }], "总结要点");
    expect(promptCustom).toContain("总结要点");
  });

  test("sessionDisplayTopic：优先 summary.topic，兜底首条用户提问并剥离上传头", () => {
    expect(cleanTopic("[已上传文件，已保存到本机]\n- D:\\a.png\n\n帮我看看这张图")).toBe("帮我看看这张图");
    const baseSummary = {
      sessionId: "abc12345", title: "Project · abc12345", cwd: "D:\\Project",
      origin: "phone" as const, startedAt: 1000, state: { phase: "idle" as const, since: 1000, activeTools: 0 },
      pendingDecisions: 0, lastSeq: 0,
    };
    expect(sessionDisplayTopic({ ...baseSummary, topic: "分析我的工作" })).toBe("分析我的工作");
    expect(sessionDisplayTopic(baseSummary, [
      { id: "u1", seq: 1, order: 1, ts: 1, kind: "user", text: "/cost", origin: "phone" },
      { id: "u2", seq: 2, order: 2, ts: 2, kind: "user", text: "梳理全部项目架构", origin: "phone" },
    ])).toBe("梳理全部项目架构");
  });

  test("send_file 工具保留在顶层不被折叠，并正确提取文件路径列表", () => {
    const mkTool = (id: string, name: string, inputPreview = "{}") => ({
      id, seq: 1, order: 1, ts: 1, kind: "tool" as const, toolUseId: id, name,
      category: "file" as const, title: name, inputPreview, hasFull: false, status: "ok" as const, startedAt: 1, endedAt: 2, durationMs: 1,
    });
    const sendBlk = mkTool("t3", "mcp__claudedock__send_file", JSON.stringify({ paths: ["D:\\docs\\报价单.xlsx", "D:\\docs\\说明.md"] }));
    expect(isSendFileTool(sendBlk)).toBe(true);
    expect(extractSendFilePaths(sendBlk.inputPreview)).toEqual(["D:\\docs\\报价单.xlsx", "D:\\docs\\说明.md"]);
    const items = buildTimelineItems([mkTool("t1", "Glob"), mkTool("t2", "Read"), sendBlk]);
    expect(items.map((it) => it.type)).toEqual(["step-group", "block"]);
    expect(items[1]?.type === "block" && items[1].block.id).toBe("t3");
  });
});
