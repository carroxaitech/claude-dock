import { describe, expect, test } from "bun:test";
import { invertLightness, TERM_DEFAULT_BG, TERM_DEFAULT_FG, themeColor } from "../src/lib/term-colors";

describe("P18-S9 终端画面随页面主题", () => {
  const light = { light: true, pageBg: "#ffffff", pageFg: "#111827" };
  const dark = { light: false, pageBg: "#0b1220", pageFg: "#f3f4f6" };
  test("深色页面原样使用屏幕模型颜色", () => {
    expect(themeColor("#d77757", "fg", dark)).toBe("#d77757");
    expect(themeColor(TERM_DEFAULT_BG, "bg", dark)).toBe(TERM_DEFAULT_BG);
  });
  test("浅色页面：默认前景/背景用页面颜色，其他颜色亮度反转、色相保持", () => {
    expect(themeColor(TERM_DEFAULT_BG, "bg", light)).toBe("#ffffff");
    expect(themeColor(TERM_DEFAULT_FG, "fg", light)).toBe("#111827");
    expect(themeColor("#ffffff", "fg", light)).toBe("#000000"); // 白字 → 黑字
    expect(themeColor("#373737", "bg", light)).toBe("#c8c8c8"); // 深色底 → 浅灰底
    expect(themeColor("#999999", "fg", light)).toBe("#666666");
    const orange = invertLightness("#d77757"); // Claude 橙仍偏橙且更深，在白底上可读
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(orange.slice(i, i + 2), 16)) as [number, number, number];
    expect(r).toBeGreaterThan(g); expect(g).toBeGreaterThan(b);
    expect(r + g + b).toBeLessThan(0xd7 + 0x77 + 0x57);
  });
  test("非法颜色原样返回", () => {
    expect(invertLightness("red")).toBe("red");
  });
});

import { HubClient, isCredentialReason } from "../src/lib/hub-client";
import { initialState, store } from "../src/state/store";

describe("P18-S10 后台回来提示配对失败", () => {
  test("只有凭据类原因才算配对失效", () => {
    expect(isCredentialReason("bad access token")).toBe(true);
    expect(isCredentialReason("token_rotated")).toBe(true);
    expect(isCredentialReason("auth timeout")).toBe(false);
    expect(isCredentialReason("first frame must be auth")).toBe(false);
    expect(isCredentialReason(undefined)).toBe(false);
  });
  test("Hub 以 1008 auth timeout（旧版）或 4408 关闭：不显示配对失效，并会重连", async () => {
    for (const ev of [{ code: 1008, reason: "auth timeout" }, { code: 4408, reason: "auth timeout" }]) {
      const sockets: Array<{ onclose: ((e?: { code?: number; reason?: string }) => void) | null; onopen: (() => void) | null; send: (d: string) => void; close: () => void; readyState: number; onmessage: unknown; onerror: unknown }> = [];
      const client = new HubClient({
        getAuth: () => ({ t: "tok" }), wsUrl: "ws://test/ws",
        wsFactory: () => { const w = { onclose: null, onopen: null, onmessage: null, onerror: null, readyState: 1, send: () => {}, close: () => {} }; sockets.push(w); return w as unknown as WebSocket; },
      });
      client.connect();
      sockets[0]!.onclose?.(ev);
      expect(store.getSnapshot().authError).toBeNull();
      await Bun.sleep(1500);
      expect(sockets.length).toBe(2);
      client.disconnect();
      store.set({ ...initialState });
    }
  });
});
