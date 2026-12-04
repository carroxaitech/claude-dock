/**
 * 聊天软件设置（P19-S8 / S9，功能键 m）：查看状态、设置 Telegram 机器人或飞书应用、获取一次性绑定码、解除绑定。
 * 凭据写入 config.json（产品模式为 data\config.json），输入时以 * 回显，之后不再显示。
 * 守护进程按 config.json 热加载，3 秒内启动或重启对应通道。
 */
import { loadConfig, loadRawConfig, saveConfig } from "../config";
import { BIND_CODE_TTL_MS, createBindCode, loadChannelsState, unbindChannel } from "../daemon/channels/store";
import { CHANNEL_LABEL, CHANNEL_NAMES, type ChannelName } from "../daemon/channels/types";

export interface SetupUI {
  print: (line: string) => void;
  /** 读一行；mask 为 true 时回显 *（输入令牌、密钥）；输入结束返回 null */
  readLine: (prompt: string, mask?: boolean) => Promise<string | null>;
}

export function channelConfigured(home: string, name: ChannelName): boolean {
  const c = loadConfig(home).channels[name] as Record<string, unknown>;
  if (c.enabled !== true) return false;
  if (name === "telegram") return typeof c.botToken === "string" && c.botToken.trim() !== "";
  return typeof c.appId === "string" && c.appId.trim() !== "" && typeof c.appSecret === "string" && c.appSecret.trim() !== "";
}

export function channelStatusLines(home: string): string[] {
  const st = loadChannelsState(home);
  return CHANNEL_NAMES.map((n) => {
    const b = st.bindings[n];
    const s = !channelConfigured(home, n) ? "未设置" : b ? `已绑定${b.userName ? `（${b.userName}）` : ""}` : "已设置，未绑定";
    return `  ${CHANNEL_LABEL[n]}：${s}`;
  });
}

export function saveTelegramSetup(home: string, botToken: string, proxy: string): void {
  const raw = loadRawConfig(home);
  raw.channels = { ...raw.channels, telegram: { ...raw.channels.telegram, enabled: true, botToken: botToken.trim(), proxy: proxy.trim() } };
  saveConfig(home, raw);
}
export function saveFeishuSetup(home: string, appId: string, appSecret: string): void {
  const raw = loadRawConfig(home);
  raw.channels = { ...raw.channels, feishu: { ...raw.channels.feishu, enabled: true, appId: appId.trim(), appSecret: appSecret.trim() } };
  saveConfig(home, raw);
}

function showBindCode(home: string, ui: SetupUI): void {
  const code = createBindCode(home);
  ui.print("");
  ui.print(`  绑定码：${code}（${Math.round(BIND_CODE_TTL_MS / 60000)} 分钟内有效，只能用一次）`);
  ui.print(`  在 Telegram 或飞书里给机器人发送：/bind ${code}`);
  ui.print("  绑定后，只有你的账号能控制这台电脑上的会话；输错 5 次绑定码会作废。");
}

/** 功能键 m 的完整流程；返回后由调用方提示"按任意键返回" */
export async function runChannelSetup(home: string, ui: SetupUI): Promise<void> {
  ui.print("  聊天软件（在 Telegram / 飞书里查看进展、回答 Claude 的提问、发送指令）");
  for (const l of channelStatusLines(home)) ui.print(l);
  ui.print("  [1] 设置 Telegram 机器人   [2] 设置飞书应用   [3] 获取绑定码   [4] 解除绑定   [回车] 返回");
  const pick = ((await ui.readLine("  请选择: ")) ?? "").trim();
  if (pick === "1") {
    ui.print("  在 Telegram 里找 @BotFather，发送 /newbot 创建机器人，把它给出的令牌粘贴到这里。");
    const token = ((await ui.readLine("  机器人令牌: ", true)) ?? "").trim();
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) { ui.print("  令牌格式不对（应类似 123456789:AA…），未保存。"); return; }
    const proxy = ((await ui.readLine("  代理地址（国内一般需要，例如 http://127.0.0.1:10808；直接回车表示不用代理）: ")) ?? "").trim();
    if (proxy && !/^(https?|socks5h?):\/\/[^\s]+$/i.test(proxy)) { ui.print("  代理地址格式不对，未保存。"); return; }
    saveTelegramSetup(home, token, proxy);
    ui.print("  已保存。后台服务会在几秒内连接 Telegram。");
    showBindCode(home, ui);
    return;
  }
  if (pick === "2") {
    ui.print("  在飞书开放平台创建企业自建应用，开启机器人能力，事件与回调都选\"使用长连接接收\"，然后填写应用凭证。");
    ui.print("  （如需在飞书里收发图片/文件，请在应用权限中一并勾选\"获取与上传图片或文件资源 (im:resource)\"。）");
    const appId = ((await ui.readLine("  App ID: ")) ?? "").trim();
    if (!/^cli_[A-Za-z0-9]+$/.test(appId)) { ui.print("  App ID 格式不对（应以 cli_ 开头），未保存。"); return; }
    const secret = ((await ui.readLine("  App Secret: ", true)) ?? "").trim();
    if (secret.length < 16) { ui.print("  App Secret 太短，未保存。"); return; }
    saveFeishuSetup(home, appId, secret);
    ui.print("  已保存。后台服务会在几秒内连接飞书。");
    showBindCode(home, ui);
    return;
  }
  if (pick === "3") {
    if (!CHANNEL_NAMES.some((n) => channelConfigured(home, n))) { ui.print("  还没有设置任何聊天软件，请先选 1 或 2。"); return; }
    showBindCode(home, ui);
    return;
  }
  if (pick === "4") {
    const bound = CHANNEL_NAMES.filter((n) => loadChannelsState(home).bindings[n]);
    if (bound.length === 0) { ui.print("  当前没有绑定。"); return; }
    let target: ChannelName = bound[0]!;
    if (bound.length > 1) {
      const which = ((await ui.readLine(`  解除哪个？[1] ${CHANNEL_LABEL[bound[0]!]}  [2] ${CHANNEL_LABEL[bound[1]!]}: `)) ?? "").trim();
      if (which === "2") target = bound[1]!; else if (which !== "1") return;
    }
    unbindChannel(home, target);
    ui.print(`  已解除 ${CHANNEL_LABEL[target]} 的绑定。`);
  }
}
