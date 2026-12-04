// P1-S1 自测：启动 claude 后 60 秒内收到 SessionStart 并正常退出（同时验证 T1/T8）。
import { ProbeSession, sleep } from "./harness";
const s = new ProbeSession("p-smoke");
await s.start({ model: "haiku" });
const has = s.hooks.some((h) => h.event === "SessionStart");
console.log(`ACTIONS ${JSON.stringify(s.startupActions)} exited=${s.exited}`);
console.log(`SMOKE SessionStart=${has} hooks=${s.hooks.map((h) => h.event).join(",")}`);
if (!has) { s.saveScreen("screen-smoke-fail.txt"); console.log(s.screenText().slice(-2000)); }
await s.stop();
await sleep(300);
console.log(has ? "SMOKE: PASS" : "SMOKE: FAIL");
process.exit(has ? 0 : 1);
