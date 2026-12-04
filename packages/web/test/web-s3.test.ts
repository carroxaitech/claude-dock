import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { needsIosInstall, urlBase64ToUint8Array } from "../src/lib/push";

const PUBLIC = join(import.meta.dir, "..", "public");

test("P12-S3：VAPID 公钥转 Uint8Array", () => {
  const key = urlBase64ToUint8Array("AQIDBA");
  expect([...key]).toEqual([1, 2, 3, 4]);
  const long = urlBase64ToUint8Array(Buffer.alloc(65, 7).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
  expect(long.length).toBe(65);
  expect(long[0]).toBe(7);
});

test("P12-S3：iOS 主屏幕提示判定", () => {
  expect(needsIosInstall("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148", false)).toBe(true);
  expect(needsIosInstall("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148", true)).toBe(false);
  expect(needsIosInstall("Mozilla/5.0 (Linux; Android 14)", false)).toBe(false);
});

test("P12-S3：manifest 与 sw 内容契约（S4 在浏览器中验可达）", () => {
  const m = JSON.parse(readFileSync(join(PUBLIC, "manifest.webmanifest"), "utf8")) as { name: string; display: string; start_url: string; icons: Array<{ sizes: string }> };
  expect(m.name).toBe("Claude Dock");
  expect(m.display).toBe("standalone");
  expect(m.start_url).toBe("/");
  expect(m.icons.map((i) => i.sizes)).toEqual(["192x192", "512x512"]);
  const sw = readFileSync(join(PUBLIC, "sw.js"), "utf8");
  expect(sw).toContain('self.addEventListener("push"');
  expect(sw).toContain("showNotification");
  expect(sw).toContain("notificationclick");
  expect(sw).toContain("openWindow(\"/\")");
  const icon = readFileSync(join(PUBLIC, "icons", "icon-192.png"));
  expect(icon.subarray(1, 4).toString()).toBe("PNG");
});
