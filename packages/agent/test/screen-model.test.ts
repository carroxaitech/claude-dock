import { test, expect } from "bun:test";
import { TerminalFrameSchema } from "@claudedock/shared";
import { ScreenModel, frameText } from "../src/session/screen-model";
import { waitFor } from "./util";
import { TerminalView } from "../src/session/terminal-view";
import type { AgentMsg } from "@claudedock/shared";

test("ScreenModel：只回当前屏、静默无帧、只更新变化行、resize 全帧", async () => {
  const s = new ScreenModel(40, 10);
  s.open("v1");
  s.push(Array.from({ length: 120 }, (_, i) => `LINE-${i}\r\n`).join(""));
  const f = (await s.capture("sess", "v1"))!;
  expect(TerminalFrameSchema.safeParse({ ...f, v: 1 }).success || TerminalFrameSchema.safeParse(f).success).toBe(true);
  expect(f.lines.length).toBe(10);
  expect(f.baseFrameId).toBe(0);
  expect(f.historyRows).toBeGreaterThan(100);
  expect(await s.capture("sess", "v1")).toBeNull();
  s.push("NEW");
  const diff = (await s.capture("sess", "v1"))!;
  expect(diff.baseFrameId).toBe(f.frameId);
  expect(diff.lines.length).toBe(1);
  const full = (await s.capture("sess", "v1", true))!;
  expect(full.baseFrameId).toBe(0);
  expect(full.lines.length).toBe(10);
  s.resize(60, 12);
  s.push("AFTER-RESIZE");
  const rz = (await s.capture("sess", "v1"))!;
  expect(rz.cols).toBe(60);
  expect(rz.rows).toBe(12);
  expect(rz.baseFrameId).toBe(0);
  expect(frameText(rz)).toContain("AFTER-RESIZE");
  expect(s.visibleText()).toContain("AFTER-RESIZE");
  s.dispose();
});

test("ScreenModel：两视图独立阅读、滚动与 latest", async () => {
  const s = new ScreenModel(40, 10);
  s.open("a"); s.open("b");
  s.push(Array.from({ length: 160 }, (_, i) => `ROW-${i}\r\n`).join(""));
  const r = await s.scroll("a", -30, 1, 1, false);
  expect(r.code).toBe("viewport_updated");
  const fa = (await s.capture("sess", "a"))!;
  const fb = (await s.capture("sess", "b"))!;
  expect(fa.reading).toBe(true);
  expect(fb.reading).toBe(false);
  expect(fb.viewportY - fa.viewportY).toBe(30);
  s.latest("a");
  const la = (await s.capture("sess", "a"))!;
  expect(la.reading).toBe(false);
  expect(la.viewportY).toBe(la.historyRows);
  s.dispose();
});

test("ScreenModel：备用屏 SGR 滚轮与 scrollMode", async () => {
  const s = new ScreenModel(40, 10);
  s.open("v1");
  s.push("\x1b[?1049h\x1b[?1000h\x1b[?1006h");
  expect((await s.scroll("v1", -2, 3, 4, false)).code).toBe("no_control");
  const up = await s.scroll("v1", -2, 3, 4, true);
  expect(up.code).toBe("input_written");
  expect(up.inputs).toEqual(["\x1b[<64;3;4M", "\x1b[<64;3;4M"]);
  expect((await s.scroll("v1", 1, 3, 4, true)).inputs).toEqual(["\x1b[<65;3;4M"]);
  s.push("\x1b[?1000l\x1b[?1006l");
  const unsupported = await s.scroll("v1", -1, 3, 4, true);
  expect(unsupported.code).toBe("scroll_unsupported");
  expect(unsupported.inputs).toEqual([]);
  s.dispose();
});

test("ScreenModel：默认鼠标编码保留单字节（非 ConPTY）", async () => {
  const s = new ScreenModel(40, 10, false);
  s.open("v1");
  s.push("\x1b[?1049h\x1b[?1000h");
  const result = await s.scroll("v1", -1, 3, 4, true);
  expect(result.inputs).toEqual([Buffer.from([27, 91, 77, 96, 35, 36])]);
  expect((await s.scroll("v1", 1, 3, 4, true)).inputs).toEqual([Buffer.from([27, 91, 77, 97, 35, 36])]);
  s.dispose();
});

test("ScreenModel：ConPTY 不转发旧式鼠标编码", async () => {
  const s = new ScreenModel(40, 10, true);
  s.open("v1");
  s.push("\x1b[?1049h\x1b[?1000h\x1b[?1006l");
  const result = await s.scroll("v1", -1, 3, 4, true);
  expect(result.code).toBe("scroll_unsupported");
  expect(result.inputs).toEqual([]);
  s.dispose();
});

test("ScreenModel：ConPTY 鼠标追踪不劫持普通屏历史翻阅", async () => {
  const s = new ScreenModel(40, 10, true);
  s.open("v1");
  s.push("\x1b[?1003;1006h" + Array.from({ length: 80 }, (_, i) => `HOST-${i}\r\n`).join(""));
  const result = await s.scroll("v1", -10, 3, 4, false);
  expect(result.code).toBe("viewport_updated");
  expect(result.inputs).toEqual([]);
  expect((await s.capture("sess", "v1"))!.reading).toBe(true);
  s.dispose();
});

test("ScreenModel：PC 历史裁剪后钳制最早保留行", async () => {
  const s = new ScreenModel(40, 10);
  s.open("v1");
  s.push(Array.from({ length: 80 }, (_, i) => `OLD-${i}\r\n`).join(""));
  await s.scroll("v1", -60, 1, 1, false);
  await s.scroll("v1", -60, 1, 1, false);
  s.push(Array.from({ length: 10100 }, (_, i) => `NEW-${i}\r\n`).join(""));
  const frame = (await s.capture("sess", "v1"))!;
  expect(frame.reading).toBe(true);
  expect(frame.viewportY).toBe(0);
  expect(frame.historyRows).toBe(10000);
  expect(frame.lines.length).toBe(10);
  expect(frameText(frame).includes("OLD-")).toBe(false);
  s.dispose();
});

test("ScreenModel：宽字符属性光标与视口重建 epoch 隔离", async () => {
  const s = new ScreenModel(40, 10);
  s.open("v1");
  s.push("\x1b[1;31m中文🙂\x1b[0m");
  const frame = (await s.capture("sess", "v1"))!;
  expect(frameText(frame).includes("中文🙂")).toBe(true);
  expect(frame.lines[0]!.cells[0]![4]).toBe(2);
  expect(frame.lines[0]!.cells[0]![3] & 1).toBe(1);
  expect(frame.lines[0]!.cells[0]![1]).toBe("#cd3131");
  s.push("\x1b[?25l");
  const hidden = (await s.capture("sess", "v1"))!;
  expect(hidden.cursor.visible).toBe(false);
  expect(hidden.lines.length).toBe(0);
  // 视口重建与 epoch 隔离
  const other = new ScreenModel(40, 10);
  expect(other.epoch).not.toBe(s.epoch);
  other.open("v1");
  const baseline = (await s.capture("sess", "v1", true))!;
  s.resetView("v1");
  expect((await s.capture("sess", "v1"))!.baseFrameId).toBe(0);
  s.closeAll();
  expect(s.viewCount).toBe(0);
  expect((await s.scroll("v1", -1, 1, 1, false)).code).toBe("view_closed");
  s.open("v1");
  expect((await s.capture("sess", "v1"))!.frameId).toBeGreaterThan(baseline.frameId);
  s.dispose(); other.dispose();
});

test("TerminalView：启动检测 bypass_confirm 与 startup_prompt", async () => {
  const mk = () => {
    const screen = new ScreenModel(80, 24);
    const sent: AgentMsg[] = [];
    const view = new TerminalView({
      sessionId: "sess", screen,
      send: (_to, m) => sent.push(m),
      writePty: () => {},
      resizePty: () => {},
      getWindowSize: () => ({ cols: 80, rows: 24 }),
      getLastPcKeyAt: () => 0,
      narrowIdleSeconds: 10, pumpMs: 60000, recheckMs: 60000,
    });
    return { screen, view };
  };
  // 风险确认：屏幕出现 Bypass Permissions → bypass_confirm（只报一次）
  {
    const { screen, view } = mk();
    let phase = "starting";
    const got: string[] = [];
    view.startStartupWatch(() => phase, Date.now(), (ev) => got.push(ev));
    screen.push("WARNING: Claude Code running in Bypass Permissions mode\r\n> 1. No, exit\r\n  2. Yes, I accept\r\n");
    await waitFor(() => got.length > 0, 5000);
    expect(got).toEqual(["bypass_confirm"]);
    expect(view.startupNotifiedKind).toBe("bypass_confirm");
    phase = "idle";
    await Bun.sleep(700);
    expect(got).toHaveLength(1);
    view.dispose(); screen.dispose();
  }
  // 启动停滞：startedAt 在 15 秒前、无 bypass 字样 → startup_prompt
  {
    const { screen, view } = mk();
    const got: string[] = [];
    view.startStartupWatch(() => "starting", Date.now() - 16000, (ev) => got.push(ev));
    await waitFor(() => got.length > 0, 5000);
    expect(got).toEqual(["startup_prompt"]);
    expect(view.startupNotifiedKind).toBe("startup_prompt");
    view.dispose(); screen.dispose();
  }
});

test("TerminalView：open 推全帧、close 后不再推送、scroll epoch 校验", async () => {
  const screen = new ScreenModel(80, 24);
  const sent: AgentMsg[] = [];
  const resizes: { c: number; r: number }[] = [];
  const view = new TerminalView({
    sessionId: "sess", screen,
    send: (_to, m) => sent.push(m),
    writePty: () => {},
    resizePty: (c, r) => resizes.push({ c, r }),
    getWindowSize: () => ({ cols: 80, rows: 24 }),
    getLastPcKeyAt: () => 0,
    narrowIdleSeconds: 10, pumpMs: 60000, recheckMs: 60000,
  });
  screen.push("HELLO-TERM\r\n");
  await view.open("browser-1", 80, 24);
  const frames = sent.filter((m) => m.type === "terminal.frame");
  expect(frames.length).toBe(1);
  expect(sent.some((m) => m.type === "terminal.status")).toBe(true);
  const bad = await view.scroll("browser-1", "wrong-epoch", -3);
  expect(bad.ok).toBe(false);
  const ok = await view.scroll("browser-1", screen.epoch, -3);
  expect(ok.ok).toBe(true);
  view.close("browser-1");
  const n = sent.length;
  screen.push("MORE\r\n");
  await view.pumpOnce();
  expect(sent.length).toBe(n);
  view.dispose();
  screen.dispose();
});
