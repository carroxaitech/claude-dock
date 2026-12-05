import { createHub } from "./hub";
import { log } from "./log";

process.on("unhandledRejection", (e) => {
  log("error", "hub", "unhandledRejection", { error: String(e).slice(0, 200) });
});

const deviceToken = process.env.DEVICE_TOKEN ?? "";
if (!deviceToken || deviceToken.length < 24) {
  console.error("DEVICE_TOKEN 未设置或长度小于 24，拒绝启动");
  process.exit(2);
}
const hub = createHub({
  port: Number(process.env.PORT ?? 3091),
  host: process.env.HOST ?? "127.0.0.1",
  dataDir: process.env.DATA_DIR ?? "./data",
  webRoot: process.env.WEB_ROOT ?? "./web",
  deviceToken,
  publicUrl: process.env.PUBLIC_URL,
  updateAllowRepos: process.env.UPDATE_ALLOW_REPOS,
  updatePublic: /^(1|true|yes)$/i.test(process.env.UPDATE_PUBLIC ?? ""),
});
log("info", "hub", "started", { url: hub.url, publicUrl: process.env.PUBLIC_URL ?? "" });
