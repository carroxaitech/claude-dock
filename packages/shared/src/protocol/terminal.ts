import { z } from "zod";

const identity = z.string().min(1).max(128);
const color = z.string().regex(/^#[0-9a-f]{6}$/i);

export const TerminalCellSchema = z.tuple([
  z.string().max(2048), color, color,
  z.number().int().min(0).max(127),
  z.number().int().min(1).max(400),
]);

// §5.5：移植旧项目 TerminalFrame，viewId 为浏览器连接 ID，其余校验原样保留。
export const TerminalFrameSchema = z.object({
  type: z.literal("terminal.frame"),
  sessionId: identity,
  viewId: identity,
  epoch: identity,
  frameId: z.number().int().positive(),
  baseFrameId: z.number().int().nonnegative(),
  cols: z.number().int().min(20).max(400),
  rows: z.number().int().min(10).max(200),
  buffer: z.enum(["normal", "alternate"]),
  scrollMode: z.enum(["history", "application", "none"]),
  viewportY: z.number().int().nonnegative(),
  historyRows: z.number().int().nonnegative(),
  reading: z.boolean(),
  applicationCursorKeys: z.boolean(),
  bracketedPaste: z.boolean(),
  cursor: z.object({ x: z.number().int().nonnegative(), y: z.number().int(), visible: z.boolean() }),
  lines: z.array(z.object({ row: z.number().int().nonnegative(), cells: z.array(TerminalCellSchema).max(400) })).max(200),
}).superRefine((frame, context) => {
  const indices = new Set<number>();
  for (const line of frame.lines) {
    if (line.row >= frame.rows || indices.has(line.row) || line.cells.reduce((width, cell) => width + cell[4], 0) > frame.cols) {
      context.addIssue({ code: "custom", message: "终端视口行数据无效" });
    }
    indices.add(line.row);
  }
  if (frame.baseFrameId === 0 && indices.size !== frame.rows) {
    context.addIssue({ code: "custom", message: "完整视口必须包含所有显示行" });
  }
});

export type TerminalCell = z.infer<typeof TerminalCellSchema>;
export type TerminalFrame = z.infer<typeof TerminalFrameSchema>;
