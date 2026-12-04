import { test, expect } from "@playwright/test";
import { getState, openNewSession, openPaired, sendText, waitFor } from "./helpers";

// 诊断用（P18-S11）：仅在设置 E2E_CLAUDE_CMD（真实 Claude）时运行。打开 /model，检查网页没有丢弃消息、没有误报配对失效。
test.skip(!process.env.E2E_CLAUDE_CMD, "需要 E2E_CLAUDE_CMD");
test("R1 真实 Claude：/model 打开终端画面不误报配对失效、没有格式不合规的消息", async ({ page }) => {
  const warns: string[] = [];
  page.on("console", (m) => { if (m.type() === "warning" || m.type() === "error") warns.push(m.text()); });
  await openPaired(page);
  const sid = await openNewSession(page);
  await waitFor(page, (s) => s.states[sid]?.phase === "idle" || s.states[sid]?.phase === "waiting_input", 40000, "claude ready").catch(() => undefined);
  await page.waitForTimeout(3000);
  await sendText(page, "/model");
  await expect(page.locator(".terminal-pane")).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(6000);
  const st = await getState(page);
  console.log("DIAG authError=", st.authError, "lastError=", st.lastError, "frame=", st.terminalFrames[sid] ? `${st.terminalFrames[sid]!.cols}x${st.terminalFrames[sid]!.rows}` : "none");
  for (const w of warns) console.log("DIAG warn:", w.slice(0, 900));
  await page.screenshot({ path: "../tmp/e2e/shots/R1-real-model.png" });
  await page.getByRole("button", { name: "Esc", exact: true }).click().catch(() => undefined);
  expect(st.authError).toBeNull();
  expect(warns.filter((w) => w.includes("格式不合规"))).toEqual([]);
});
