/**
 * 聊天端通用终端 TUI 屏幕清洗与变化检测（不硬编码任何 Claude Code 命令名）：
 * - 自动裁剪终端前后空行、尾空格，并把超宽装饰分隔线缩短到适合手机竖屏的宽度；
 * - 对比命令发出前后的屏幕文本，判断是否弹出了交互式 TUI 面板，并优先提取变化区域；
 * - 判断按 Esc / 回车后界面是否已回到命令前的基线状态（用于自动收尾卡片）。
 */

const LONG_RULE_RE = /([─━═\-_=┄┈╌╍]{16,})/g;

/** 规范化终端可见文本，去掉行尾空格与无意义首尾空行 */
export function normalizeScreenLines(raw: string): string[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/\s+$/g, ""));
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** 将超长横线压短到 24 个字符，避免在手机聊天框内折行成多段 */
function compactDecorations(line: string): string {
  return line.replace(LONG_RULE_RE, (m) => m[0]!.repeat(Math.min(24, m.length)));
}

/** 比较两次屏幕快照是否发生实质性内容变化（忽略纯空白/首尾空行抖动） */
export function screensDifferMeaningfully(beforeRaw: string, afterRaw: string): boolean {
  const a = normalizeScreenLines(beforeRaw).join("\n");
  const b = normalizeScreenLines(afterRaw).join("\n");
  if (a === b) return false;
  // 至少有非空字符差异
  const compactA = a.replace(/\s+/g, "");
  const compactB = b.replace(/\s+/g, "");
  return compactA !== compactB;
}

/**
 * 计算按 Esc/回车后界面是否已基本回到基线（或退出交互弹窗）：
 * - 基线与当前规范化文本完全一致 → true；
 * - 或当前屏幕不再包含常见交互提示，且与基线尾部高度一致（仅多了 1-2 行状态回显如 "Set model to ..."）。
 */
export function screenReturnedToBaseline(baselineRaw: string, currentRaw: string, openedScreenRaw: string): boolean {
  const base = normalizeScreenLines(baselineRaw);
  const cur = normalizeScreenLines(currentRaw);
  const opened = normalizeScreenLines(openedScreenRaw);
  if (cur.join("\n") === base.join("\n")) return true;
  if (cur.join("\n") === opened.join("\n")) return false;
  // 统计当前行里有多少行原本就存在于 baseline，以及有多少行是 opened 新增的弹窗行
  const baseSet = new Set(base.filter((l) => l.trim().length > 0));
  const openedOnly = opened.filter((l) => l.trim().length > 0 && !baseSet.has(l));
  if (openedOnly.length === 0) return false;
  const curSet = new Set(cur.filter((l) => l.trim().length > 0));
  let stillShowingOverlay = 0;
  for (const line of openedOnly) {
    if (curSet.has(line)) stillShowingOverlay++;
  }
  // 弹窗独有行绝大多数都消失了（保留 <= 20%），说明已退出原弹窗
  return stillShowingOverlay / openedOnly.length <= 0.2;
}

/** 提取从基线到退出后新增的简短确认提示行（如 "Set model to yy-claude-pro"），最多 3 行 */
export function extractExitSummary(baselineRaw: string, currentRaw: string, openedScreenRaw: string): string {
  const baseSet = new Set(normalizeScreenLines(baselineRaw).map((l) => l.trim()).filter(Boolean));
  const openedSet = new Set(normalizeScreenLines(openedScreenRaw).map((l) => l.trim()).filter(Boolean));
  const fresh: string[] = [];
  for (const rawLine of normalizeScreenLines(currentRaw)) {
    const t = rawLine.trim();
    if (!t || baseSet.has(t) || openedSet.has(t)) continue;
    // 跳过纯装饰线和空输入提示符
    if (/^[─━═\-_=┄┈╌╍\s]+$/.test(t)) continue;
    if (/^[❯>$#]\s*$/.test(t)) continue;
    fresh.push(compactDecorations(t));
    if (fresh.length >= 3) break;
  }
  return fresh.join("\n");
}

/** 将终端可见纯文本格式化为适合 TG / 飞书等宽代码块展示的片段 */
export function formatScreenSnapshot(
  raw: string,
  opts: { baseline?: string; maxLines?: number; maxChars?: number } = {},
): string {
  const maxLines = opts.maxLines ?? 30;
  const maxChars = opts.maxChars ?? 2200;
  let lines = normalizeScreenLines(raw).map(compactDecorations);

  // 合并连续多空行
  const collapsed: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line === "") {
      blankRun++;
      if (blankRun <= 1) collapsed.push("");
    } else {
      blankRun = 0;
      collapsed.push(line);
    }
  }
  lines = collapsed;

  // 若给了基线且总行数较多，优先从首个变化行开始截取（确保弹窗置顶可见）
  if (opts.baseline !== undefined && lines.length > maxLines) {
    const baseLines = normalizeScreenLines(opts.baseline).map(compactDecorations);
    let firstDiff = 0;
    const minLen = Math.min(baseLines.length, lines.length);
    while (firstDiff < minLen && baseLines[firstDiff] === lines[firstDiff]) firstDiff++;
    if (firstDiff > 0 && lines.length - firstDiff <= maxLines) {
      lines = lines.slice(Math.max(0, firstDiff - 1));
    } else {
      lines = lines.slice(-maxLines);
    }
  } else if (lines.length > maxLines) {
    lines = lines.slice(-maxLines);
  }

  // 再清一次首尾空行
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  let out = lines.join("\n");
  if (!out) return "(终端屏幕为空)";
  if (out.length > maxChars) {
    out = `…\n${out.slice(-(maxChars - 2))}`;
  }
  return out;
}
