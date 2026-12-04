import { useEffect, useRef, useState } from "react";
import type { TerminalCell } from "@claudedock/shared";
import type { HubClient } from "../lib/hub-client";
import { newReqId } from "../lib/hub-client";
import { computeTermSize, terminalFontSize } from "../lib/format";
import { TERM_DEFAULT_BG, themeColor, type TermTheme } from "../lib/term-colors";
import { useStore } from "../state/store";

/** 终端画面左右留白（px），文字不贴屏幕边缘（P18-S9） */
const TERM_PAD = 6;

/**
 * 终端画面（P18-S3）：占据会话页的中间区域（不再是全屏抽屉），下方是键盘面板。
 * 打开时按区域尺寸发送 terminal.open；区域大小变化（键盘面板展开/收起、键盘弹出）时重新发送，伪终端随之调整。
 * 字号按列数撑满宽度，不截断；单指上下滑动翻阅历史。
 */
export default function TerminalPane({ sessionId, client }: { sessionId: string; client: HubClient }) {
  const state = useStore();
  const frame = state.terminalFrames[sessionId];
  const status = state.terminalStatus[sessionId];
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ lastY: number; acc: number } | null>(null);
  const sizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const [tooSmall, setTooSmall] = useState(false);

  useEffect(() => {
    const el = wrapRef.current;
    const open = () => {
      const size = computeTermSize((el?.clientWidth ?? 360) - TERM_PAD * 2, el?.clientHeight ?? 400);
      const prev = sizeRef.current;
      if (prev && prev.cols === size.cols && prev.rows === size.rows) return;
      sizeRef.current = size;
      void client.send({ type: "terminal.open", v: 1, sessionId, cols: size.cols, rows: size.rows });
    };
    open();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ro = typeof ResizeObserver !== "undefined" && el ? new ResizeObserver(() => { if (timer) clearTimeout(timer); timer = setTimeout(open, 250); }) : null;
    if (ro && el) ro.observe(el);
    return () => {
      ro?.disconnect(); if (timer) clearTimeout(timer);
      sizeRef.current = null;
      void client.send({ type: "terminal.close", v: 1, sessionId });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !frame) return;
    const bounds = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(bounds.width * ratio));
    canvas.height = Math.max(1, Math.round(bounds.height * ratio));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(ratio, ratio);
    // P18-S9：随页面主题（浅色页面时颜色做亮度反转，默认前景/背景用页面颜色）
    const css = getComputedStyle(document.documentElement);
    const theme: TermTheme = {
      light: document.documentElement.dataset.theme !== "dark",
      pageBg: css.getPropertyValue("--bg").trim() || "#ffffff",
      pageFg: css.getPropertyValue("--fg").trim() || "#111827",
    };
    const fgOf = (c: string) => themeColor(c, "fg", theme);
    const bgOf = (c: string) => themeColor(c, "bg", theme);
    ctx.fillStyle = bgOf(TERM_DEFAULT_BG);
    ctx.fillRect(0, 0, bounds.width, bounds.height);
    // P18-S10：字号按宽度撑满；高度不够时不再把字缩到看不清（输入法弹出后区域很矮），
    // 而是保持至少 11px，只显示光标附近（光标隐藏时显示最下方有内容处，Claude 的对话框在底部）的若干行
    const fitAll = terminalFontSize(bounds.width - TERM_PAD * 2, bounds.height, frame.cols, frame.rows);
    const fitWidth = Math.min(16, (bounds.width - TERM_PAD * 2 - 4) / (frame.cols * 0.6));
    // 能完整放下（只需略缩小）就整屏显示；高度明显不够时按宽度撑满的字号显示（与区域够高时字号一致），只显示部分行
    const fontSize = fitAll >= fitWidth * 0.8 ? fitAll : Math.max(fitAll, fitWidth);
    setTooSmall(fontSize < 7);
    const cellW = fontSize * 0.6;
    const cellH = fontSize * 1.32;
    const left = Math.max(0, (bounds.width - frame.cols * cellW) / 2);
    const top = 2;
    ctx.textBaseline = "top";
    const byRow = new Map<number, TerminalCell[]>();
    for (const line of frame.lines) byRow.set(line.row, line.cells);
    const visibleRows = Math.max(1, Math.min(frame.rows, Math.floor((bounds.height - top) / cellH)));
    let rowOffset = 0;
    if (visibleRows < frame.rows) {
      let anchor = frame.cursor.visible ? frame.cursor.y : -1;
      if (anchor < 0) {
        for (let r = frame.rows - 1; r >= 0; r--) if ((byRow.get(r) ?? []).some((c) => c[0] && c[0].trim())) { anchor = r; break; }
      }
      rowOffset = Math.max(0, Math.min(frame.rows - visibleRows, Math.max(0, anchor) - visibleRows + 2));
    }
    for (let row = rowOffset; row < rowOffset + visibleRows; row++) {
      let col = 0;
      for (const [text, fgRaw, bgRaw, flags, width] of byRow.get(row) ?? []) {
        const x = left + col * cellW;
        const y = top + (row - rowOffset) * cellH;
        const inverse = !!(flags & 16);
        const fg = fgOf(fgRaw), bg = bgOf(bgRaw);
        ctx.fillStyle = inverse ? fg : bg;
        ctx.fillRect(x, y, width * cellW + 0.2, cellH + 0.2);
        ctx.fillStyle = inverse ? bg : fg;
        ctx.globalAlpha = flags & 4 ? 0.6 : 1;
        ctx.font = `${flags & 2 ? "italic " : ""}${flags & 1 ? "bold " : ""}${fontSize}px "Cascadia Code", Consolas, "Noto Sans Mono", monospace`;
        if (text && !(flags & 32)) {
          ctx.fillText(text, x, y + fontSize * 0.12, width * cellW);
          // 下划线（8）与删除线（64）
          if (flags & 8) ctx.fillRect(x, y + cellH - Math.max(1, fontSize * 0.1) - 1, width * cellW, Math.max(1, fontSize * 0.07));
          if (flags & 64) ctx.fillRect(x, y + cellH * 0.52, width * cellW, Math.max(1, fontSize * 0.07));
        }
        ctx.globalAlpha = 1;
        col += width;
      }
    }
    if (frame.cursor.visible && frame.cursor.y >= rowOffset && frame.cursor.y < rowOffset + visibleRows) {
      ctx.strokeStyle = theme.light ? "#15803d" : "#7dffa2";
      ctx.strokeRect(left + frame.cursor.x * cellW, top + (frame.cursor.y - rowOffset) * cellH, cellW, cellH);
    }
    canvas.dataset.rowOffset = String(rowOffset);
    canvas.dataset.visibleRows = String(visibleRows);
    canvas.dataset.fontSize = fontSize.toFixed(1);
  }, [frame]);

  function sendScroll(deltaLines: number) {
    if (!frame || deltaLines === 0) return;
    void client.request({ type: "terminal.scroll", v: 1, reqId: newReqId(), sessionId, epoch: frame.epoch, deltaLines: Math.max(-60, Math.min(60, deltaLines)) });
  }

  return (
    <div className="terminal-pane" role="region" aria-label="终端画面">
      <div ref={wrapRef} className="terminal-wrap">
        <canvas ref={canvasRef} className="terminal-canvas" aria-label="原生终端画面，单指滑动翻阅"
          onPointerDown={(e) => { dragRef.current = { lastY: e.clientY, acc: 0 }; e.currentTarget.setPointerCapture(e.pointerId); }}
          onPointerMove={(e) => {
            const d = dragRef.current;
            if (!d) return;
            d.acc += d.lastY - e.clientY;
            d.lastY = e.clientY;
            const lines = Math.trunc(d.acc / 16);
            if (lines !== 0) { d.acc -= lines * 16; sendScroll(lines); }
          }}
          onPointerUp={() => { dragRef.current = null; }}
          onPointerCancel={() => { dragRef.current = null; }} />
        {!frame && <div className="terminal-empty">正在获取终端画面…</div>}
        {frame && tooSmall && !status?.narrow && <div className="terminal-hint">电脑上最近有键盘操作，终端仍是电脑窗口的宽度；电脑空闲约 10 秒后会自动切换为适合手机的窄屏</div>}
      </div>
    </div>
  );
}
