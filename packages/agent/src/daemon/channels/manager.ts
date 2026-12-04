/**
 * 聊天通道管理（P19-S8）：按配置启动 / 停止各通道的桥；守护进程发给 "*" 或 im:<通道> 的消息分发给对应的桥。
 * 配置热加载时只有该通道的配置变了才重启它。
 */
import type { AgentMsg, BrowserMsg } from "@claudedock/shared";
import type { DockConfig } from "../../config";
import { log } from "../../log";
import type { FileService } from "../files/service";
import type { SessionInputSource } from "../registry";
import { ChannelBridge } from "./bridge";
import { TelegramTransport } from "./telegram";
import { FeishuTransport } from "./feishu";
import { CHANNEL_NAMES, type ChannelName, type ChatTransport } from "./types";

export interface ChannelManagerOptions {
  home: string;
  sendToDaemon: (from: string, msg: BrowserMsg) => Promise<void> | void;
  deviceName: () => string;
  productName?: string;
  files?: FileService;
  onSessionActivated?: (sessionId: string, channel: ChannelName) => void;
  /** 测试用：替换传输实现 */
  transportFactory?: (name: ChannelName, cfg: Record<string, unknown>) => ChatTransport | null;
}

/** 由配置创建传输；未启用或缺少凭据时返回 null */
export function defaultTransport(name: ChannelName, c: Record<string, unknown>): ChatTransport | null {
  if (c.enabled !== true) return null;
  if (name === "telegram") {
    const token = typeof c.botToken === "string" ? c.botToken.trim() : "";
    if (!token) return null;
    return new TelegramTransport({
      botToken: token,
      ...(typeof c.proxy === "string" && c.proxy.trim() ? { proxy: c.proxy.trim() } : {}),
      ...(typeof c.apiBase === "string" && c.apiBase.trim() ? { apiBase: c.apiBase.trim() } : {}),
      ...(typeof c.pollTimeoutSec === "number" ? { pollTimeoutSec: c.pollTimeoutSec } : {}),
    });
  }
  if (name === "feishu") {
    const appId = typeof c.appId === "string" ? c.appId.trim() : "";
    const appSecret = typeof c.appSecret === "string" ? c.appSecret.trim() : "";
    if (!appId || !appSecret) return null;
    return new FeishuTransport({ appId, appSecret, ...(typeof c.apiBase === "string" && c.apiBase.trim() ? { apiBase: c.apiBase.trim() } : {}) });
  }
  return null;
}

export class ChannelManager {
  private o: ChannelManagerOptions;
  private bridges = new Map<ChannelName, { bridge: ChannelBridge; key: string }>();
  constructor(o: ChannelManagerOptions) { this.o = o; }

  apply(cfg: DockConfig): void {
    const all = (cfg.channels ?? {}) as Record<string, Record<string, unknown>>;
    for (const name of CHANNEL_NAMES) {
      const c = all[name] ?? {};
      const key = JSON.stringify(c);
      const cur = this.bridges.get(name);
      if (cur && cur.key === key) continue;
      if (cur) { cur.bridge.stop(); this.bridges.delete(name); log("info", "channel", "stopped", { channel: name }); }
      const transport = (this.o.transportFactory ?? defaultTransport)(name, c);
      if (!transport) continue;
      const progress = typeof c.progressIntervalMs === "number" ? c.progressIntervalMs : undefined;
      const bridge = new ChannelBridge({
        home: this.o.home, transport, sendToDaemon: this.o.sendToDaemon, deviceName: this.o.deviceName,
        ...(this.o.productName ? { productName: this.o.productName } : {}),
        ...(this.o.files ? { files: this.o.files } : {}),
        ...(this.o.onSessionActivated ? { onSessionActivated: this.o.onSessionActivated } : {}),
        ...(progress !== undefined ? { progressIntervalMs: progress } : {}),
      });
      this.bridges.set(name, { bridge, key });
      bridge.start();
      log("info", "channel", "started", { channel: name });
    }
  }
  /** 守护进程同步会话的最近交互来源给全部聊天通道桥 */
  noteSessionSource(sessionId: string, source: SessionInputSource): void {
    for (const { bridge } of this.bridges.values()) {
      bridge.noteSessionSource(sessionId, source);
    }
  }
  /** 守护进程的 sendToBrowser 同时调用这里：to 为 "*" 时发给全部桥，为 im:<通道> 时只发给该桥 */
  deliver(to: string, msg: AgentMsg): void {
    for (const { bridge } of this.bridges.values()) {
      if (to === "*" || to === bridge.browserId) bridge.deliver(msg);
    }
  }
  running(): ChannelName[] { return [...this.bridges.keys()]; }
  boundChannels(): ChannelName[] {
    const out: ChannelName[] = [];
    for (const [name, { bridge }] of this.bridges.entries()) {
      if (bridge.isBound()) out.push(name);
    }
    return out;
  }
  async pushFile(
    rawPath: string,
    target: "feishu" | "telegram" | "all",
    opts?: { sessionId?: string; note?: string },
  ): Promise<Array<{ channel: ChannelName; ok: boolean; reason?: string }>> {
    const names: ChannelName[] = target === "all" ? this.boundChannels() : [target];
    const results: Array<{ channel: ChannelName; ok: boolean; reason?: string }> = [];
    for (const name of names) {
      const entry = this.bridges.get(name);
      if (!entry) {
        results.push({ channel: name, ok: false, reason: "通道未启用" });
        continue;
      }
      const res = await entry.bridge.pushFile(rawPath, opts);
      results.push({ channel: name, ...res });
    }
    return results;
  }
  stop(): void {
    for (const { bridge } of this.bridges.values()) bridge.stop();
    this.bridges.clear();
  }
}
