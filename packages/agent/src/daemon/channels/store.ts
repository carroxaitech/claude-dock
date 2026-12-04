/**
 * 聊天通道的绑定状态：state/channels.json（P19-S8）。
 * - bindings：每个通道绑定的一个账号（userId、chatId）；
 * - pending：一次性绑定码（只存 sha256，10 分钟有效，用一次即失效）。
 * 绑定码由启动界面 / 菜单进程生成，守护进程在收到 /bind 时读取校验，所以放在文件里而不是内存。
 */
import { createHash, randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../../atomic-write";
import { stateDir } from "../../paths";
import type { ChannelName } from "./types";

export const BIND_CODE_TTL_MS = 10 * 60 * 1000;
/** 错误次数达到上限时作废绑定码（防止猜码） */
export const BIND_CODE_MAX_WRONG = 5;
export interface ChannelBinding { userId: string; chatId: string; userName?: string; boundAt: number }
export interface ChannelsState {
  bindings: Partial<Record<ChannelName, ChannelBinding>>;
  pending?: { codeHash: string; expiresAt: number; wrong?: number };
}

export function channelsStatePath(home: string): string { return join(stateDir(home), "channels.json"); }
const hash = (code: string) => createHash("sha256").update(`claudedock-bind:${code}`).digest("hex");

export function loadChannelsState(home: string): ChannelsState {
  const f = channelsStatePath(home);
  if (!existsSync(f)) return { bindings: {} };
  try {
    const raw = JSON.parse(readFileSync(f, "utf8")) as Partial<ChannelsState>;
    return { bindings: raw.bindings && typeof raw.bindings === "object" ? raw.bindings : {}, ...(raw.pending ? { pending: raw.pending } : {}) };
  } catch { return { bindings: {} }; }
}
export function saveChannelsState(home: string, s: ChannelsState): void {
  atomicWriteFileSync(channelsStatePath(home), JSON.stringify(s, null, 2));
}

/** 生成新的 6 位绑定码（覆盖旧码），返回明文码供显示 */
export function createBindCode(home: string, now = Date.now()): string {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const s = loadChannelsState(home);
  s.pending = { codeHash: hash(code), expiresAt: now + BIND_CODE_TTL_MS };
  saveChannelsState(home, s);
  return code;
}

/** 校验并消费绑定码；成功时写入该通道的绑定（替换旧账号） */
export function consumeBindCode(home: string, channel: ChannelName, code: string, who: Omit<ChannelBinding, "boundAt">, now = Date.now()):
  { ok: true } | { ok: false; reason: "no_code" | "expired" | "wrong" | "too_many" } {
  const s = loadChannelsState(home);
  if (!s.pending) return { ok: false, reason: "no_code" };
  if (now > s.pending.expiresAt) { delete s.pending; saveChannelsState(home, s); return { ok: false, reason: "expired" }; }
  if (hash(code.trim()) !== s.pending.codeHash) {
    const wrong = (s.pending.wrong ?? 0) + 1;
    if (wrong >= BIND_CODE_MAX_WRONG) { delete s.pending; saveChannelsState(home, s); return { ok: false, reason: "too_many" }; }
    s.pending.wrong = wrong;
    saveChannelsState(home, s);
    return { ok: false, reason: "wrong" };
  }
  delete s.pending;
  s.bindings[channel] = { ...who, boundAt: now };
  saveChannelsState(home, s);
  return { ok: true };
}

export function unbindChannel(home: string, channel: ChannelName): boolean {
  const s = loadChannelsState(home);
  if (!s.bindings[channel]) return false;
  delete s.bindings[channel];
  saveChannelsState(home, s);
  return true;
}
