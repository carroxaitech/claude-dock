import { test, expect } from "@playwright/test";
import {
  ensureShotsDir, frameText, getState, openNewSession, openPaired, pidAlive, ptyWrite, readMeta, readUrl,
  restartHub, sendText, sessionInfo, setFakeEnv, setWorkDirs, shot, startDaemon, stopDaemon, waitDecision, waitFor, waitIdle,
} from "./helpers";

test.describe.configure({ mode: "serial" });
ensureShotsDir();

test("E1 配对登录与刷新保持", async ({ page }) => {
  await openPaired(page);
  expect(page.url()).not.toContain("#t=");
  await shot(page, "E1-home");
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Claude Dock" })).toBeVisible();
  await waitFor(page, (s) => s.deviceOnline, 20000, "online after reload");
  await expect(page.getByText("请通过电脑上的配对链接")).toHaveCount(0);
});

test("E2 新建会话进入会话页", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await shot(page, "E2-session");
  await page.getByRole("button", { name: "← 返回" }).click();
  await expect(page.locator(".session-card")).toHaveCount(1, { timeout: 10000 });
  const st = await getState(page);
  expect(st.sessionOrder).toContain(sid);
});

test("E3 multi 时间线", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  // 记录状态序列（P17-S6：蓝图要求状态条变化符合预期）
  await page.evaluate((id) => {
    const w = window as unknown as { __phaseLog: string[]; __cdStore: { subscribe: (f: () => void) => void; getSnapshot: () => { states: Record<string, { phase: string }> } } };
    w.__phaseLog = [];
    w.__cdStore.subscribe(() => { const p = w.__cdStore.getSnapshot().states[id]?.phase; if (p && w.__phaseLog[w.__phaseLog.length - 1] !== p) w.__phaseLog.push(p); });
  }, sid);
  await sendText(page, "multi");
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "assistant" && b.final), 30000, "final");
  await waitIdle(page, sid);
  await shot(page, "E3-multi");
  // 依次出现：两个工具块 → 子代理 → 任务清单 → 最终回复（按 order）
  const st3 = await getState(page);
  const blocks3 = (st3.blocks[sid] ?? []) as Array<{ kind: string; name?: string; final?: boolean; order: number; agentId?: string }>;
  const ord = (pred: (b: { kind: string; name?: string; final?: boolean; agentId?: string }) => boolean) => blocks3.find(pred)?.order ?? -1;
  const oRead = ord((b) => b.kind === "tool" && b.name === "Read" && !b.agentId);
  const oGrep = ord((b) => b.kind === "tool" && b.name === "Grep" && !b.agentId);
  const oSub = ord((b) => b.kind === "subagent");
  const oTasks = ord((b) => b.kind === "tasks");
  const oFinal = ord((b) => b.kind === "assistant" && b.final === true);
  expect(oRead).toBeGreaterThanOrEqual(0);
  expect([oRead, oGrep, oSub, oTasks, oFinal]).toEqual([...[oRead, oGrep, oSub, oTasks, oFinal]].sort((a, b) => a - b));
  expect(new Set([oRead, oGrep, oSub, oTasks, oFinal]).size).toBe(5);
  // 状态序列依次包含 thinking → tool → idle
  const phases = await page.evaluate(() => (window as unknown as { __phaseLog: string[] }).__phaseLog);
  const iThink = phases.indexOf("thinking");
  const iTool = phases.indexOf("tool", iThink);
  const iIdle = phases.indexOf("idle", iTool);
  expect(iThink, `phases=${phases.join(",")}`).toBeGreaterThanOrEqual(0);
  expect(iTool, `phases=${phases.join(",")}`).toBeGreaterThan(iThink);
  expect(iIdle, `phases=${phases.join(",")}`).toBeGreaterThan(iTool);
  // multi：外层工具 + 子代理内工具。P18-S8：子任务默认折叠为一行，点开后才渲染内部工具
  await expect(page.locator(".blk-tool").first()).toBeVisible();
  await expect(page.locator(".blk-subagent")).toBeVisible();
  // P18-S11：思考摘要显示，且排在第一个工具之前
  await expect(page.locator(".blk-thinking").first()).toContainText("先读取 a.txt");
  const order = await page.evaluate(() => {
    const all = [...document.querySelectorAll(".blk-thinking, .blk-assistant, .blk-tool")];
    return all.map((e) => (e.classList.contains("blk-thinking") ? "T" : e.classList.contains("blk-assistant") ? "A" : "tool")).slice(0, 3).join(",");
  });
  expect(order).toBe("T,A,tool"); // 与 JSONL 中的先后一致：思考摘要 → 说明文字 → 工具
  const subHead = page.locator(".blk-subagent > .tool-head");
  await expect(subHead).toHaveAttribute("aria-expanded", "false");
  await expect(subHead).toContainText(/\d+ 步/);
  await subHead.click();
  await expect(subHead).toHaveAttribute("aria-expanded", "true");
  expect((await page.locator(".blk-tool").count())).toBeGreaterThanOrEqual(2);
  // 工具默认一行：标题不换行
  const h = await page.locator(".blk-tool .tool-head").first().boundingBox();
  expect(h!.height).toBeLessThan(48);
  await expect(page.locator(".tasks-pin")).toBeVisible();
});

test("E4 perm 与 run（跳过权限）", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await sendText(page, "perm echo hi");
  await waitDecision(page, sid, "permission");
  await shot(page, "E4-perm-card");
  await page.getByRole("button", { name: "允许" }).click();
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "tool" && b.status === "ok"), 30000, "perm ok");
  await waitIdle(page, sid);
  await expect(page.locator(".st-ok .tool-status")).toContainText("✓");

  await sendText(page, "run echo hi");
  await waitFor(page, (s) => (s.blocks[sid] ?? []).filter((b) => b.kind === "tool" && b.status === "ok").length >= 2, 30000, "run ok");
  await waitIdle(page, sid);
  const st = await getState(page);
  expect((st.decisions[sid] ?? []).length).toBe(0);
  await shot(page, "E4-run");
});

test("E5 电脑先答撤销卡片", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await sendText(page, "perm echo pc");
  await waitDecision(page, sid, "permission");
  await ptyWrite(sid, "1");
  // 蓝图 E5：卡片 3 秒内撤销，并显示"已在电脑上处理"
  await waitFor(page, (s) => !(s.decisions[sid] ?? []).length, 3000, "decision cleared within 3s");
  await expect(page.locator(".decision-card")).toHaveCount(0);
  await expect(page.getByText(/已在电脑上处理/).first()).toBeVisible({ timeout: 1000 });
  await waitIdle(page, sid);
  await shot(page, "E5-pc-first");
});

test("E6 ask / ask multi", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await sendText(page, "ask");
  await waitDecision(page, sid, "question");
  await expect(page.locator(".decision-card h3")).toHaveText("Claude 提问");
  // P18-S5：选项说明浮层——点 ⓘ 显示说明与预览，点空白处关闭，不影响卡片布局
  const cardBox = await page.locator(".decision-card").boundingBox();
  await page.getByRole("button", { name: "说明 · Blue" }).click();
  const dlg = page.getByRole("dialog", { name: "选项说明：Blue" });
  await expect(dlg).toBeVisible();
  await expect(dlg).toContainText("Choose blue");
  await expect(dlg.locator(".info-preview")).toHaveText('color = "#0000ff"');
  expect(await page.locator(".decision-card").boundingBox()).toEqual(cardBox);
  await shot(page, "E6-option-info");
  await page.locator(".info-backdrop").click({ position: { x: 10, y: 10 } });
  await expect(dlg).toHaveCount(0);
  await page.getByRole("button", { name: "Blue", exact: true }).click();
  await page.getByRole("button", { name: "提交回答" }).click();
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "assistant" && (b.markdown ?? "").includes("Blue")), 30000, "ask blue");
  await waitIdle(page, sid);

  await sendText(page, "ask multi");
  await waitDecision(page, sid, "question");
  await page.getByRole("button", { name: "Red", exact: true }).click();
  await page.getByRole("button", { name: "Blue", exact: true }).click();
  await page.getByRole("button", { name: "提交回答" }).click();
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "assistant" && (b.markdown ?? "").includes("Red")), 30000, "ask multi");
  await waitIdle(page, sid);
  await shot(page, "E6-ask");
});

test("E7 plan 批准与要求修改", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await sendText(page, "plan");
  await waitDecision(page, sid, "plan");
  await page.getByRole("button", { name: "批准计划" }).click();
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "assistant" && (b.markdown ?? "").includes("开始执行计划")), 30000, "plan approve");
  await waitIdle(page, sid);

  await sendText(page, "plan");
  await waitDecision(page, sid, "plan");
  await page.locator(".decision-card input.text-input").fill("请改短一点");
  await page.getByRole("button", { name: "要求修改" }).click();
  await waitDecision(page, sid, "plan", 30000);
  await page.getByRole("button", { name: "批准计划" }).click();
  await waitFor(page, (s) => (s.blocks[sid] ?? []).filter((b) => b.kind === "assistant" && (b.markdown ?? "").includes("开始执行计划")).length >= 2, 30000, "plan 2");
  await waitIdle(page, sid);
  await shot(page, "E7-plan");
});

test("E8 /model 终端面板", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  // 蓝图 E8 的真实路径：不预先打开终端，发送 /model 后面板自动打开并进入窄屏，选择器仍可见（P17-S6）
  await expect(page.locator(".terminal-pane")).toHaveCount(0);
  await sendText(page, "/model");
  // P18：终端占中间区域，底部换成键盘面板（默认快捷键页）
  await expect(page.locator(".terminal-pane")).toBeVisible({ timeout: 10000 });
  await expect(page.locator(".kb-panel")).toBeVisible();
  await waitFor(page, (s) => s.terminalStatus[sid]?.narrow === true, 10000, "narrow");
  await waitFor(page, (s) => /Select\s*model/i.test(frameText(s, sid)) && /2\.\s*beta/.test(frameText(s, sid)), 15000, "model menu after narrow");
  await page.getByRole("button", { name: "↓", exact: true }).click();
  await page.waitForTimeout(200);
  await page.getByRole("button", { name: "Enter", exact: true }).click();
  await waitFor(page, (s) => /Set model to/i.test(frameText(s, sid)), 15000, "model applied on screen");
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "command" && ((b.output ?? "").includes("Set model to") || b.name === "model")), 20000, "model cmd");
  await shot(page, "E8-model");
});

test("E9 /usage 窄屏", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  // P18：终端模式下底部是键盘面板，文字从对话页的输入栏发送（发送斜杠命令后终端自动打开）
  await sendText(page, "/usage");
  await expect(page.locator(".terminal-pane")).toBeVisible({ timeout: 10000 });
  await waitFor(page, (s) => frameText(s, sid).includes("USAGE PANEL"), 15000, "usage panel");
  await page.waitForTimeout(600); // 等键盘面板布局稳定后（尺寸变化会重新发送 terminal.open）再比较
  await waitFor(page, (s) => s.terminalStatus[sid]?.narrow === true, 5000, "narrow");
  // 蓝图 E9：cols 等于面板按 computeTermSize（P18-S9：13px 字宽 0.62、行高 1.4，左右各留 6px，限 40–100 / 12–50）算出的值，且帧的 cols 与之相同
  const expected = await page.evaluate(() => {
    const el = document.querySelector(".terminal-wrap") as HTMLElement;
    return {
      cols: Math.min(100, Math.max(40, Math.floor((el.clientWidth - 12) / (13 * 0.62)))),
      rows: Math.min(50, Math.max(12, Math.floor(el.clientHeight / (13 * 1.4)))),
    };
  });
  await waitFor(page, (s) => s.terminalStatus[sid]?.cols === expected.cols && s.terminalStatus[sid]?.rows === expected.rows, 5000, `status ${expected.cols}x${expected.rows}`);
  await waitFor(page, (s) => s.terminalFrames[sid]?.cols === expected.cols, 5000, "frame cols");
  await page.getByRole("button", { name: "Esc", exact: true }).click();
  await page.waitForTimeout(500);
  await shot(page, "E9-usage");
});

test("E10 mcp 状态条", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await sendText(page, "mcp 1500");
  await waitFor(page, (s) => {
    const line = page.locator(".state-line");
    void line;
    const st = s.states[sid];
    return st?.phase === "tool" && !!st.label;
  }, 15000, "mcp tool phase");
  // 状态行应含 demo/wait 一类标签（fake mcp 场景）
  await expect(page.locator(".state-line")).toContainText(/demo|wait|MCP|工具/i);
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "tool" && b.status === "ok"), 30000, "mcp ok");
  await waitIdle(page, sid);
  await shot(page, "E10-mcp");
});

test("E11 slow 停止=已中断", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await sendText(page, "slow 10000");
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "tool" && b.status === "running"), 15000, "slow running");
  await page.getByRole("button", { name: "停止" }).click();
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "tool" && (b.error === "已中断" || b.status === "error")), 20000, "interrupted");
  await expect(page.locator(".tool-status", { hasText: "已中断" })).toBeVisible();
  await waitIdle(page, sid);
  await shot(page, "E11-stop");
});

test("E12 滚动与轮次导航", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  for (let i = 0; i < 32; i++) {
    const before = (await getState(page)).blocks[sid]?.length ?? 0;
    await sendText(page, `echo-pad-${i}`);
    await waitFor(page, (s) => ((s.blocks[sid] ?? []).length > before), 20000, `pad grow ${i}`);
    await waitIdle(page, sid, 20000);
  }
  const st = await getState(page);
  expect((st.blocks[sid] ?? []).length).toBeGreaterThanOrEqual(60);
  const scroller = page.locator("[data-testid='virtuoso-scroller']").first();
  const distBottom = () => scroller.evaluate((el) => { const e = el as HTMLElement; return e.scrollHeight - e.scrollTop - e.clientHeight; });
  // P18-S11：在底部时，新内容到来保持贴底
  await expect.poll(distBottom, { timeout: 5000 }).toBeLessThan(48);
  await sendText(page, "echo-pad-stick");
  await waitIdle(page, sid);
  await page.waitForTimeout(400);
  expect(await distBottom()).toBeLessThan(48);
  // 用户上滑离开底部（滚轮）：新内容到来不再跟随，位置不动，出现"↓ N 条新内容"
  await page.locator(".timeline").hover();
  await page.mouse.wheel(0, -100000);
  await page.waitForTimeout(800);
  const topBefore = await scroller.evaluate((el) => (el as HTMLElement).scrollTop);
  await sendText(page, "echo-pad-final");
  await waitIdle(page, sid);
  const newBtn = page.getByRole("button", { name: /条新内容/ });
  await expect(newBtn).toBeVisible({ timeout: 5000 });
  expect(Math.abs((await scroller.evaluate((el) => (el as HTMLElement).scrollTop)) - topBefore)).toBeLessThan(5);
  await newBtn.click();
  await expect(newBtn).toHaveCount(0, { timeout: 5000 });
  await expect.poll(distBottom, { timeout: 5000 }).toBeLessThan(48);
  // 回到顶部 / 回到底部
  await page.getByRole("button", { name: "回到顶部" }).click();
  await expect.poll(() => scroller.evaluate((el) => (el as HTMLElement).scrollTop), { timeout: 5000 }).toBeLessThan(5);
  await page.getByRole("button", { name: "回到底部" }).click();
  await expect.poll(distBottom, { timeout: 5000 }).toBeLessThan(48);
  // 上一轮 / 下一轮：滚动位置变化，且视口顶部附近是用户块
  const topOf = () => scroller.evaluate((el) => (el as HTMLElement).scrollTop);
  const userNearTop = () => page.evaluate(() => {
    const sc = document.querySelector("[data-testid='virtuoso-scroller']") as HTMLElement;
    const top = sc.getBoundingClientRect().top;
    return [...document.querySelectorAll(".blk-user")].some((el) => Math.abs(el.getBoundingClientRect().top - top) < 120);
  });
  // 连续三次"上一轮"：每次都向上滚动，且视口顶部是用户块
  let prevTop = await topOf();
  for (let i = 0; i < 3; i++) {
    await page.getByRole("button", { name: "上一轮" }).click();
    await expect.poll(topOf, { timeout: 5000 }).toBeLessThan(prevTop);
    await expect.poll(userNearTop, { timeout: 5000 }).toBe(true);
    await page.waitForTimeout(300);
    prevTop = await topOf();
  }
  // "下一轮"：向下滚动到下一个用户块
  await page.getByRole("button", { name: "下一轮" }).click();
  await expect.poll(topOf, { timeout: 5000 }).toBeGreaterThan(prevTop);
  await expect.poll(userNearTop, { timeout: 5000 }).toBe(true);
  await shot(page, "E12-scroll");
});

test("E13 断线恢复补齐", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await sendText(page, "slow 6000");
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "tool" && b.status === "running"), 15000, "slow start");
  const beforeSeq = (await getState(page)).lastSeq?.[sid] ?? 0;
  void beforeSeq;
  await restartHub();
  // 网页应自动重连并最终 idle，块无重复 id
  await waitIdle(page, sid, 60000);
  const st = await getState(page);
  const blocks = st.blocks[sid] ?? [];
  const ids = blocks.map((b) => b.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(blocks.some((b) => b.kind === "tool")).toBe(true);
  await shot(page, "E13-reconnect");
});

test("E14 结束会话", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  const { claudePid } = await sessionInfo(sid);
  expect(claudePid).toBeTruthy();
  expect(pidAlive(claudePid!)).toBe(true);
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "结束会话" }).click();
  await page.waitForURL((u) => !u.pathname.includes("/s/"), { timeout: 15000 });
  await waitFor(page, (s) => !s.sessionOrder.includes(sid), 15000, "session removed");
  // 蓝图 E14：fake-claude 进程 5 秒内结束
  await expect.poll(() => pidAlive(claudePid!), { timeout: 5000 }).toBe(false);
  await shot(page, "E14-closed");
});

test("E15 布局无横向溢出", async ({ page }) => {
  await openPaired(page);
  for (const w of [360, 412]) {
    await page.setViewportSize({ width: w, height: 800 });
    await page.waitForTimeout(200);
    const ok = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    expect(ok, `width ${w}`).toBe(true);
    const font = await page.evaluate(() => {
      const body = getComputedStyle(document.body).fontSize;
      const input = document.querySelector(".input-text");
      const inputFs = input ? getComputedStyle(input).fontSize : "17px";
      return { body, inputFs };
    });
    // 默认（中号）正文 17px；输入框不小于 16px
    expect(parseFloat(font.body)).toBe(17);
    expect(parseFloat(font.inputFs)).toBeGreaterThanOrEqual(16);
  }
  await shot(page, "E15-layout");
});

test("E16 设置持久化", async ({ page }) => {
  await openPaired(page);
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "大" }).click();
  await page.getByRole("button", { name: "深色" }).click();
  await page.reload({ waitUntil: "domcontentloaded" });
  // reload 后仍在 /settings，直接断言偏好按钮（不必再点首页「设置」）
  await expect(page.getByRole("button", { name: "大" })).toHaveClass(/btn-primary/);
  await expect(page.getByRole("button", { name: "深色" })).toHaveClass(/btn-primary/);
  await shot(page, "E16-settings");
});

test("E17 退出登录", async ({ page }) => {
  await openPaired(page);
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page.getByText("请通过电脑上的配对链接")).toBeVisible();
  await shot(page, "E17-logout");
  // 恢复登录态
  await page.goto(readUrl(), { waitUntil: "domcontentloaded" });
});

test("E18 推送开关：授予通知权限后发出订阅请求（P12-S3 自测点）", async ({ page, context }) => {
  await context.grantPermissions(["notifications"]);
  // 无头浏览器没有真实推送服务：模拟 PushManager 返回固定订阅
  await page.addInitScript(() => {
    const fakeSub = {
      endpoint: "https://push.example.invalid/claude-dock-e2e", expirationTime: null,
      keys: { p256dh: "BPfakeKeyForE2E", auth: "authE2E" },
      toJSON() { return { endpoint: this.endpoint, expirationTime: null, keys: this.keys }; },
      async unsubscribe() { current = null; return true; },
    };
    let current: unknown = null;
    const PM = (window as unknown as { PushManager?: { prototype: Record<string, unknown> } }).PushManager;
    if (PM) {
      PM.prototype.subscribe = async () => { current = fakeSub; return fakeSub; };
      PM.prototype.getSubscription = async () => current;
    }
  });
  await openPaired(page);
  await page.getByRole("button", { name: "设置" }).click();
  const sw = page.getByRole("switch");
  await expect(sw).toHaveText(/推送：关/);
  const reqP = page.waitForRequest((r) => r.url().endsWith("/api/push/subscribe") && r.method() === "POST", { timeout: 20000 });
  await sw.click();
  const req = await reqP;
  expect(req.headers()["authorization"]).toMatch(/^Bearer /);
  expect((JSON.parse(req.postData() ?? "{}") as { subscription: { endpoint: string } }).subscription.endpoint).toBe("https://push.example.invalid/claude-dock-e2e");
  await expect(sw).toHaveText(/推送：开/, { timeout: 10000 });
  await shot(page, "E18-push");
  // 关掉，避免测试订阅留在 Hub
  const unsubP = page.waitForRequest((r) => r.url().endsWith("/api/push/unsubscribe") && r.method() === "POST", { timeout: 20000 });
  await sw.click();
  await unsubP;
  await expect(sw).toHaveText(/推送：关/, { timeout: 10000 });
});

test("E20 真实时序（JSONL 晚 800ms 写入）下最终回复只出现一次", async ({ page }) => {
  await setFakeEnv("FAKE_JSONL_LAG_MS", "800");
  try {
    await openPaired(page);
    const sid = await openNewSession(page);
    await sendText(page, "dedupe check");
    await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "assistant" && b.final), 30000, "final");
    await page.waitForTimeout(3000); // 覆盖补读时间点
    const st = await getState(page);
    expect((st.blocks[sid] ?? []).filter((b) => b.kind === "assistant" && b.markdown === "echo: dedupe check")).toHaveLength(1);
    await expect(page.locator(".blk-assistant", { hasText: "echo: dedupe check" })).toHaveCount(1);
    await shot(page, "E20-dedupe");
  } finally { await setFakeEnv("FAKE_JSONL_LAG_MS", null); }
});

test("E21 没有常用目录时，新建会话面板提示先在电脑上配置；电脑上添加后自动出现", async ({ page }) => {
  const meta = readMeta();
  await openPaired(page);
  await setWorkDirs([]);
  try {
    await waitFor(page, (s) => ((s as unknown as { device?: { workDirs: string[] } }).device?.workDirs.length ?? -1) === 0, 10000, "workDirs empty");
    await page.getByRole("button", { name: "＋ 新建会话" }).click();
    await expect(page.getByText(/请先在电脑上运行 start\.bat/)).toBeVisible();
    await expect(page.getByRole("button", { name: "打开", exact: true })).toBeDisabled();
    await shot(page, "E21-no-dirs");
    // 电脑上添加常用目录后，守护进程热加载配置并广播快照，面板中自动出现
    await setWorkDirs([meta.workDir]);
    await expect(page.getByRole("dialog", { name: "新建会话" }).getByRole("button", { name: meta.workDir, exact: true })).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(/请先在电脑上运行 start\.bat/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "打开", exact: true })).toBeEnabled();
  } finally { await setWorkDirs([meta.workDir]); }
});

test("E22 终端键盘面板：电脑键盘页的 Shift 一次性生效、字母与回车送达；输入法页打字回车送达；可收起", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await page.getByRole("button", { name: "终端" }).click();
  await expect(page.locator(".kb-panel")).toBeVisible();
  // 电脑键盘页：Shift（一次性）+ h、i、Enter → fake 收到 "Hi" 并回显
  await page.getByRole("tab", { name: "电脑键盘" }).click();
  await page.getByRole("button", { name: "Shift", exact: true }).click();
  await expect(page.getByRole("button", { name: "Shift", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "H", exact: true }).click();
  await expect(page.getByRole("button", { name: "Shift", exact: true })).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "I", exact: true }).click();
  await page.getByRole("button", { name: "Enter", exact: true }).click();
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "assistant" && b.markdown === "echo: Hi"), 15000, "echo Hi");
  // 第 2 页有功能键与方向键
  await page.getByRole("button", { name: "符号与功能键" }).click();
  await expect(page.getByRole("button", { name: "F12", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "PgUp", exact: true })).toBeVisible();
  // 输入法页：打字后回车
  await page.getByRole("tab", { name: "输入法" }).click();
  const ime = page.locator(".kb-ime-input");
  // P18-S10：多行文本框（浏览器不弹自动填充栏），与发送键同一行
  expect(await ime.evaluate((el) => el.tagName)).toBe("TEXTAREA");
  await ime.fill("abc");
  await ime.press("Enter");
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "assistant" && b.markdown === "echo: abc"), 15000, "echo abc");
  // 长按"发送"只输入不回车；再点一次（框为空）只发回车 → 提交
  const send = page.getByRole("button", { name: "发送（长按只输入）" });
  const [ib, sb] = [await ime.boundingBox(), await send.boundingBox()];
  expect(Math.abs((ib!.y + ib!.height / 2) - (sb!.y + sb!.height / 2))).toBeLessThan(6);
  await ime.fill("xyz");
  await send.hover(); await page.mouse.down(); await page.waitForTimeout(700); await page.mouse.up();
  await page.waitForTimeout(800);
  expect((await getState(page)).blocks[sid]!.some((b) => b.kind === "assistant" && b.markdown === "echo: xyz")).toBe(false);
  await expect(ime).toHaveValue("");
  await send.click();
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "assistant" && b.markdown === "echo: xyz"), 15000, "echo xyz");
  // 输入法页面板很矮；快捷键页按键不再有中文提示、单行
  expect((await page.locator(".kb-panel").boundingBox())!.height).toBeLessThan(110);
  await shot(page, "E22-keyboard");
  await page.getByRole("tab", { name: "快捷键" }).click();
  expect(await page.locator(".kb-key-hint").count()).toBe(0);
  expect((await page.getByRole("button", { name: "Esc", exact: true }).boundingBox())!.height).toBeLessThan(44);
  await shot(page, "E22-shortcuts");
  // 收起后可再打开；返回对话后输入栏回到底部
  await page.getByRole("button", { name: "收起键盘" }).click();
  await expect(page.locator(".kb-panel")).toHaveCount(0);
  await page.getByRole("button", { name: "⌨ 键盘" }).click();
  await expect(page.locator(".kb-panel")).toBeVisible();
  await page.getByRole("button", { name: "对话", exact: true }).click();
  await expect(page.locator(".input-text")).toBeVisible();
});

test("E23 布局与输入：底部输入栏贴底、中间可滚动；手机输入法的回车（无 keydown）也能发送", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  // 输入栏贴在可视区域底部
  const geo = await page.evaluate(() => {
    const bar = document.querySelector(".session-foot")!.getBoundingClientRect();
    return { barBottom: Math.round(bar.bottom), vh: window.innerHeight, docScroll: document.documentElement.scrollHeight <= window.innerHeight + 1 };
  });
  expect(Math.abs(geo.barBottom - geo.vh)).toBeLessThanOrEqual(2);
  expect(geo.docScroll).toBe(true); // 页面本身不滚动，只有中间区域滚动
  // 输入法回车：只触发原生 beforeinput(insertLineBreak)，没有 keydown
  const box = page.locator(".input-text");
  await box.fill("ime enter one");
  await box.evaluate((el) => { el.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertLineBreak", bubbles: true, cancelable: true })); });
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "assistant" && b.markdown === "echo: ime enter one"), 15000, "ime enter via beforeinput");
  await expect(box).toHaveValue("");
  // 兜底：输入法直接在末尾插入换行
  await box.fill("ime enter two");
  await box.press("End");
  await page.keyboard.insertText("\n");
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "assistant" && b.markdown === "echo: ime enter two"), 15000, "ime enter via newline");
  await shot(page, "E23-layout");
  // P18-S11：对话模式也有三标签面板（输入法 / 快捷键 / 电脑键盘），快捷键页可直接发 Esc；回到输入法页仍是对话输入框
  await expect(page.getByRole("tab", { name: "输入法" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "快捷键" }).click();
  await expect(page.getByRole("button", { name: "Esc", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Esc", exact: true }).click();
  await expect(page.locator(".terminal-pane")).toHaveCount(0);
  await page.getByRole("tab", { name: "输入法" }).click();
  await expect(page.locator(".input-text")).toBeVisible();
});

// 放在最后：会停止并重启守护进程
test("E19 电脑离线：首页显示离线与缓存的会话，进入能看到缓存块，不提示配对失效", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await sendText(page, "offline cache check");
  await waitFor(page, (s) => (s.blocks[sid] ?? []).some((b) => b.kind === "assistant" && b.final), 30000, "final");
  await page.waitForTimeout(1500); // 等块缓存与会话摘要落盘
  await stopDaemon();
  try {
    await waitFor(page, (s) => !s.deviceOnline, 15000, "device offline");
    await page.goto(new URL("/", page.url()).toString(), { waitUntil: "domcontentloaded" });
    await expect(page.getByText("○ 离线（显示本地缓存）")).toBeVisible({ timeout: 15000 });
    await expect(page.getByText("配对信息失效")).toHaveCount(0);
    await page.locator(".session-card").filter({ hasText: sid.slice(0, 8) }).first().click();
    await expect(page.getByText("电脑离线，显示本地缓存")).toBeVisible({ timeout: 10000 });
    await expect(page.locator(".blk-assistant", { hasText: "echo: offline cache check" })).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("配对信息失效")).toHaveCount(0);
    expect((await getState(page)).authError).toBeNull();
    await shot(page, "E19-offline");
  } finally {
    await startDaemon();
  }
});

test("E24 手机在后台漏收消息：电脑上答完提问后切回前台，卡片自动消失（P18-S6）", async ({ page }) => {
  // 代理页面的 WebSocket，paused 时丢弃服务器发往页面的消息，模拟手机浏览器在后台
  let paused = false;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((m) => { if (!paused) ws.send(m); });
    ws.onMessage((m) => server.send(m));
  });
  await openPaired(page);
  const sid = await openNewSession(page);
  await sendText(page, "ask");
  await waitDecision(page, sid, "question");
  paused = true;
  await ptyWrite(sid, "2");
  await page.waitForTimeout(2500);
  // 漏收了关闭消息：卡片仍在
  await expect(page.locator(".decision-card")).toHaveCount(1);
  paused = false;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await waitFor(page, (s) => !(s.decisions[sid] ?? []).length, 6000, "stale card cleared after resume");
  await expect(page.locator(".decision-card")).toHaveCount(0);
  await waitIdle(page, sid);
  await expect(page.getByText("你选择了 Blue").first()).toBeVisible({ timeout: 5000 });
  await shot(page, "E24-resume-sync");
});

test("E25 终端画面随页面主题：浅色页面时背景为白、彩色文字可读（P18-S9）", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await sendText(page, "/config");
  await expect(page.locator(".terminal-pane")).toBeVisible({ timeout: 10000 });
  await waitFor(page, (s) => frameText(s, sid).includes("Claude orange"), 15000, "config view");
  await page.waitForTimeout(800);
  const px = await page.evaluate(() => {
    const c = document.querySelector(".terminal-canvas") as HTMLCanvasElement;
    const ctx = c.getContext("2d")!;
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let orange = 0, dark = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i]!, g = d[i + 1]!, b = d[i + 2]!;
      if (r > 120 && r - b > 80 && g > b && r > g) orange++;
      if (r < 40 && g < 40 && b < 40) dark++;
    }
    const corner = Array.from(ctx.getImageData(c.width - 3, c.height - 3, 1, 1).data.slice(0, 3));
    return { corner, orange, dark, theme: document.documentElement.dataset.theme };
  });
  expect(px.theme).toBe("light");
  // 背景与页面一致（白），而不是原来固定的深色 #090c12
  expect(px.corner[0]!).toBeGreaterThan(240); expect(px.corner[1]!).toBeGreaterThan(240); expect(px.corner[2]!).toBeGreaterThan(240);
  // Claude 橙等颜色仍在（亮度反转后为深橙），深色文字存在（默认前景/白字反转为深色）
  expect(px.orange).toBeGreaterThan(20);
  expect(px.dark).toBeGreaterThan(50);
  await shot(page, "E25-terminal-light");
  await page.getByRole("button", { name: "Esc", exact: true }).click();
});

test("E26 终端区域很矮时（输入法弹出）字仍清楚，只显示光标/底部附近的行（P18-S10）", async ({ page }) => {
  await openPaired(page);
  const sid = await openNewSession(page);
  await sendText(page, "/config");
  await expect(page.locator(".terminal-pane")).toBeVisible({ timeout: 10000 });
  await waitFor(page, (s) => frameText(s, sid).includes("Claude orange"), 15000, "config view");
  const vp = page.viewportSize()!;
  await page.setViewportSize({ width: vp.width, height: 440 });
  await page.waitForTimeout(1200);
  const info = await page.evaluate(() => {
    const c = document.querySelector(".terminal-canvas") as HTMLCanvasElement;
    return { font: Number(c.dataset.fontSize), visible: Number(c.dataset.visibleRows), offset: Number(c.dataset.rowOffset), h: c.getBoundingClientRect().height };
  });
  const st = await getState(page);
  const rows = st.terminalFrames[sid]!.rows;
  expect(info.font).toBeGreaterThanOrEqual(11);
  expect(info.visible).toBeLessThan(rows);
  const cur = st.terminalFrames[sid]!.cursor;
  if (cur.visible) { expect(cur.y).toBeGreaterThanOrEqual(info.offset); expect(cur.y).toBeLessThan(info.offset + info.visible); }
  await shot(page, "E26-short-terminal");
  await page.setViewportSize(vp);
});
