/**
 * 聊天端通用终端 TUI 屏幕清洗与变化检测（不硬编码任何 Claude Code 命令名）：
 * - 自动裁剪终端前后空行、尾空格，并把超宽装饰分隔线缩短到适合手机竖屏的宽度；
 * - 对比命令发出前后的屏幕文本，判断是否弹出了交互式 TUI 面板，并优先提取变化区域；
 * - 判断按 Esc / 回车后界面是否已回到命令前的基线状态（用于自动收尾卡片）。
 */

const LONG_RULE_RE = /([─━═\-_=┄┈╌╍⎯—―－]{16,})/g;
const PURE_RULE_RE = /^[─━═\-_=┄┈╌╍⎯—―－\s]+$/;
const POINTER_LINE_RE = /^\s*[❯▸▶]/;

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

/** 将终端可见纯文本格式化为适合 TG / 飞书展示的紧凑片段（自动保留当前选中行与标题，绝不盲目截掉顶部） */
export function formatScreenSnapshot(
  raw: string,
  opts: { baseline?: string; maxLines?: number; maxChars?: number } = {},
): string {
  const maxLines = opts.maxLines ?? 45;
  const maxChars = opts.maxChars ?? 2600;
  let lines = normalizeScreenLines(raw).map(compactDecorations);

  // 若给了基线：裁掉顶部完全未变的旧历史/Logo，让弹出的 TUI 面板置顶直出
  let trimmedPrefix = false;
  if (opts.baseline !== undefined) {
    const baseLines = normalizeScreenLines(opts.baseline).map(compactDecorations);
    let firstDiff = 0;
    const minLen = Math.min(baseLines.length, lines.length);
    while (firstDiff < minLen && baseLines[firstDiff] === lines[firstDiff]) firstDiff++;
    if (firstDiff > 0 && firstDiff < lines.length) {
      lines = lines.slice(firstDiff);
      trimmedPrefix = true;
    }
  }

  // 合并连续多空行，并把连续多条纯装饰横线压成 1 条
  const collapsed: string[] = [];
  let blankRun = 0;
  let prevWasRule = false;
  for (const line of lines) {
    if (line === "") {
      blankRun++;
      if (blankRun <= 1 && collapsed.length > 0) collapsed.push("");
      continue;
    }
    const isRule = PURE_RULE_RE.test(line);
    if (isRule && prevWasRule) continue;
    blankRun = 0;
    prevWasRule = isRule;
    collapsed.push(line);
  }
  lines = collapsed;

  // 去掉首尾的纯装饰横线和空行
  while (lines.length > 0 && (lines[0] === "" || PURE_RULE_RE.test(lines[0]!))) lines.shift();
  while (lines.length > 0 && (lines[lines.length - 1] === "" || PURE_RULE_RE.test(lines[lines.length - 1]!))) lines.pop();

  if (lines.length > maxLines) {
    const ptrIdx = lines.findIndex((l) => POINTER_LINE_RE.test(l));
    if (ptrIdx >= 0) {
      // 以当前选中指示行（❯ / ▸ / ▶）为中心窗口，优先保住顶部标题和当前项
      const start = Math.max(0, Math.min(ptrIdx - 6, lines.length - maxLines));
      lines = lines.slice(start, start + maxLines);
    } else if (!trimmedPrefix) {
      // 全屏 TUI（整屏替换，如长列表）：优先保住顶部内容与底部快捷键提示，不盲目切掉顶部
      const headCount = Math.max(4, maxLines - 3);
      lines = [...lines.slice(0, headCount), "…", ...lines.slice(-2)];
    } else {
      lines = lines.slice(-maxLines);
    }
  }

  let out = lines.join("\n");
  if (!out) return "(终端屏幕为空)";
  if (out.length > maxChars) {
    // 字符超限时同样尽量保住开头与选中区域
    const ptrIdx = lines.findIndex((l) => POINTER_LINE_RE.test(l));
    if (ptrIdx >= 0 && ptrIdx < lines.length / 2) {
      out = `${out.slice(0, maxChars - 2)}\n…`;
    } else {
      out = `…\n${out.slice(-(maxChars - 2))}`;
    }
  }
  return out;
}
