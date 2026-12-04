import { test, expect } from "bun:test";
import type { AgentMsg } from "@claudedock/shared";
import { ScreenModel } from "../src/session/screen-model";
import { TerminalView } from "../src/session/terminal-view";

function mk(opts: { lastPcKeyAt?: number; getLastPcKeyAt?: () => number; narrowIdleSeconds?: number; recheckMs?: number; window?: { cols: number; rows: number } } = {}) {
  const screen = new ScreenModel(80, 24);
  const sent: AgentMsg[] = [];
  const resizes: { c: number; r: number }[] = [];
  const view = new TerminalView({
    sessionId: "sess", screen,
    send: (_to, m) => sent.push(m),
    writePty: () => {},
    resizePty: (c, r) => resizes.push({ c, r }),
    getWindowSize: () => opts.window ?? { cols: 80, rows: 24 },
    getLastPcKeyAt: opts.getLastPcKeyAt ?? (() => opts.lastPcKeyAt ?? 0),
    narrowIdleSeconds: opts.narrowIdleSeconds ?? 10, pumpMs: 60000, recheckMs: opts.recheckMs ?? 60000,
  });
  const statuses = () => sent.filter((m) => m.type === "terminal.status") as Array<Extract<AgentMsg, { type: "terminal.status" }>>;
  return { screen, view, sent, resizes, statuses };
}

test("P10-S2：电脑空闲时打开面板进入窄屏，伪终端被调整", async () => {
  const { view, resizes, statuses, screen } = mk({ lastPcKeyAt: 0 });
  await view.open("b1", 50, 30);
  expect(view.isNarrow).toBe(true);
  expect(resizes).toEqual([{ c: 50, r: 30 }]);
  const last = statuses().at(-1)!;
  expect(last.narrow).toBe(true);
  expect([last.cols, last.rows]).toEqual([50, 30]);
  view.dispose(); screen.dispose();
});

test("P10-S2：电脑有按键时恢复窗口尺寸并广播", async () => {
  const { view, resizes, statuses, screen } = mk({ lastPcKeyAt: 0 });
  await view.open("b1", 50, 30);
  expect(view.isNarrow).toBe(true);
  view.notePcKey();
  expect(view.isNarrow).toBe(false);
  expect(resizes.at(-1)).toEqual({ c: 80, r: 24 });
  expect(statuses().at(-1)!.narrow).toBe(false);
  view.dispose(); screen.dispose();
});

test("P10-S2：打开时电脑刚按键则不窄屏，停止按键后下次判定自动进入", async () => {
  let keyAt = Date.now();
  const { view, resizes, screen } = mk({ getLastPcKeyAt: () => keyAt, narrowIdleSeconds: 1, recheckMs: 200 });
  try {
    await view.open("b1", 50, 30);
    expect(view.isNarrow).toBe(false);
    expect(resizes).toEqual([]);
    // 停止按键超过 1 秒：下一次 200ms 判定进入窄屏
    keyAt = Date.now() - 2000;
    await Bun.sleep(600);
    expect(view.isNarrow).toBe(true);
    expect(resizes).toEqual([{ c: 50, r: 30 }]);
  } finally { view.dispose(); screen.dispose(); }
});

test("P10-S2：多浏览器以最后一个为准，全部关闭退出窄屏", async () => {
  const { view, resizes, screen } = mk({ lastPcKeyAt: 0 });
  await view.open("b1", 50, 30);
  await view.open("b2", 60, 20);
  expect(resizes.at(-1)).toEqual({ c: 60, r: 20 });
  view.close("b2");
  expect(view.isNarrow).toBe(true);
  view.close("b1");
  expect(view.isNarrow).toBe(false);
  expect(view.isOpen).toBe(false);
  expect(resizes.at(-1)).toEqual({ c: 80, r: 24 });
  view.dispose(); screen.dispose();
});
