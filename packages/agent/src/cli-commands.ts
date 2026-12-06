/**
 * 独立非交互式 CLI 子命令（v1.4.1）：
 * 覆盖常用目录（workdir）、远程服务（hub）、聊天通道（channel）与活动会话查询（sessions），
 * 方便在 SSH / ssh-mcp / 自动化脚本中无交互完成全量配置，且严格禁止在标准输出回显敏感凭据。
 */
import { existsSync, mkdirSync } from "node:fs";
import type { SessionSummary } from "@claudedock/shared";
import {
  ConfigError,
  isHubConfigured,
  LAUNCHERS,
  loadConfig,
  loadRawConfig,
  saveConfig,
  type Launcher,
} from "./config";
import { deviceName } from "./daemon/daemon";
import { BIND_CODE_TTL_MS, createBindCode, loadChannelsState, unbindChannel } from "./daemon/channels/store";
import { CHANNEL_LABEL, CHANNEL_NAMES, type ChannelName } from "./daemon/channels/types";
import { ensureLocal } from "./identity";
import { channelConfigured, channelStatusLines, saveFeishuSetup, saveTelegramSetup } from "./menu/channel-setup";
import { homeDir } from "./paths";
import { addWorkDir, listWorkDirs, removeWorkDir, workDirStore } from "./workdirs";

export type CliFlags = Record<string, string | boolean>;

function strFlag(flags: CliFlags, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function parseBoolFlag(v: string | boolean | undefined): boolean | null {
  if (v === undefined) return null;
  if (typeof v === "boolean") return v;
  const s = v.trim().toLowerCase();
  if (s === "true" || s === "1" || s === "on" || s === "yes") return true;
  if (s === "false" || s === "0" || s === "off" || s === "no") return false;
  return null;
}

function parseChannelName(raw: string | undefined): ChannelName | null {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "feishu" || s === "telegram") return s;
  return null;
}

function sameDir(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const WORKDIR_USAGE = [
  "Usage:",
  "  claudedock workdir list [--json]",
  "  claudedock workdir add <path> [--create]",
  "  claudedock workdir remove <path|index>",
].join("\n");

export async function cmdWorkdir(args: string[], flags: CliFlags, home = homeDir()): Promise<number> {
  const sub = (args[0] ?? "list").toLowerCase();
  try {
    const store = workDirStore(home);
    if (sub === "list" || sub === "ls") {
      const dirs = listWorkDirs(home, store);
      if (flags.json) {
        console.log(JSON.stringify({ mode: store.mode, workDirs: dirs }));
        return 0;
      }
      if (dirs.length === 0) {
        console.log("（暂无常用目录，可用 claudedock workdir add <path> 添加）");
        return 0;
      }
      dirs.forEach((d, i) => console.log(`[${i + 1}] ${d}`));
      return 0;
    }
    if (sub === "add") {
      const rawPath = (args[1] ?? strFlag(flags, "path") ?? "").trim();
      if (!rawPath) {
        console.error(WORKDIR_USAGE);
        return 2;
      }
      if (flags.create) {
        mkdirSync(rawPath, { recursive: true });
      }
      const existing = listWorkDirs(home, store);
      if (existing.some((d) => sameDir(d.trim(), rawPath))) {
        console.log(`常用目录已存在：${rawPath}`);
        return 0;
      }
      addWorkDir(home, rawPath, store);
      const note = existsSync(rawPath) ? "" : "（提示：该目录当前尚不存在，可带 --create 自动创建）";
      console.log(`已添加常用目录：${rawPath}${note}`);
      return 0;
    }
    if (sub === "remove" || sub === "rm" || sub === "del") {
      const target = (args[1] ?? "").trim();
      if (!target) {
        console.error(WORKDIR_USAGE);
        return 2;
      }
      const removed = removeWorkDir(home, target, store);
      if (!removed) {
        console.error(`未找到常用目录：${target}`);
        return 1;
      }
      console.log(`已移除常用目录：${removed}`);
      return 0;
    }
    console.error(WORKDIR_USAGE);
    return 2;
  } catch (e) {
    if (e instanceof ConfigError) { console.error(e.message); return 2; }
    console.error(`操作失败：${String((e as Error).message ?? e)}`);
    return 1;
  }
}

const HUB_USAGE = [
  "Usage:",
  "  claudedock hub status [--json]",
  "  claudedock hub set [--url <wss://...>] [--token <token>] [--name <deviceName>]",
  "                     [--mirror <https://...|clear>] [--clear-mirror]",
  "                     [--launcher <auto|wt|pwsh|powershell|tmux|headless>]",
  "                     [--allow-any-dir <true|false>]",
].join("\n");

export async function cmdHub(args: string[], flags: CliFlags, home = homeDir()): Promise<number> {
  const sub = (args[0] ?? "status").toLowerCase();
  try {
    if (sub === "status") {
      const cfg = loadConfig(home);
      const configured = isHubConfigured(cfg);
      const payload = {
        configured,
        hubUrl: cfg.hubUrl,
        tokenConfigured: cfg.deviceToken.trim().length > 0,
        deviceName: deviceName(cfg),
        launcher: cfg.launcher,
        allowAnyDir: cfg.allowAnyDir,
        updateMirror: cfg.updateMirror,
      };
      if (flags.json) {
        console.log(JSON.stringify(payload));
        return 0;
      }
      console.log(`状态：${configured ? "已配置" : "未配置"}`);
      console.log(`Hub 地址：${cfg.hubUrl}`);
      console.log(`设备令牌：${payload.tokenConfigured ? "已设置（不回显）" : "未设置"}`);
      console.log(`设备名称：${payload.deviceName}`);
      console.log(`会话载体：${cfg.launcher}`);
      console.log(`允许任意目录：${cfg.allowAnyDir ? "是" : "否"}`);
      console.log(`更新镜像：${cfg.updateMirror || "（无，直连 GitHub）"}`);
      return 0;
    }
    if (sub === "set") {
      const url = strFlag(flags, "url");
      const token = strFlag(flags, "token");
      const name = strFlag(flags, "name");
      const mirror = strFlag(flags, "mirror");
      const clearMirror = Boolean(flags["clear-mirror"]);
      const launcher = strFlag(flags, "launcher");
      const allowAnyDirRaw = flags["allow-any-dir"];

      if (
        url === undefined &&
        token === undefined &&
        name === undefined &&
        mirror === undefined &&
        !clearMirror &&
        launcher === undefined &&
        allowAnyDirRaw === undefined
      ) {
        console.error(HUB_USAGE);
        return 2;
      }

      const raw = loadRawConfig(home);
      const changed: string[] = [];

      if (url !== undefined) {
        const u = url.trim();
        if (!/^wss?:\/\/[^\s]+$/i.test(u)) {
          console.error("Hub 地址格式不对（应以 wss:// 或 ws:// 开头）");
          return 2;
        }
        raw.hubUrl = u;
        changed.push(`hubUrl=${u}`);
      }
      if (token !== undefined) {
        const t = token.trim();
        if (t.length < 16) {
          console.error("设备令牌太短（至少 16 位）");
          return 2;
        }
        raw.deviceToken = t;
        changed.push("deviceToken=***（已设置）");
      }
      if (name !== undefined) {
        raw.deviceName = name.trim();
        changed.push(`deviceName=${raw.deviceName || "（默认主机名）"}`);
      }
      if (clearMirror || (mirror !== undefined && (mirror.trim() === "" || mirror.trim().toLowerCase() === "clear"))) {
        raw.updateMirror = "";
        changed.push("updateMirror=（已清空）");
      } else if (mirror !== undefined) {
        const m = mirror.trim();
        if (!/^https?:\/\/[^\s]+$/i.test(m)) {
          console.error("更新镜像格式不对（应以 https:// 或 http:// 开头，或传入 clear 清空）");
          return 2;
        }
        raw.updateMirror = m;
        changed.push(`updateMirror=${m}`);
      }
      if (launcher !== undefined) {
        const l = launcher.trim() as Launcher;
        if (!(LAUNCHERS as readonly string[]).includes(l) || l === "test-inline") {
          console.error("launcher 取值无效（可选：auto | wt | pwsh | powershell | tmux | headless）");
          return 2;
        }
        raw.launcher = l;
        changed.push(`launcher=${l}`);
      }
      if (allowAnyDirRaw !== undefined) {
        const parsed = parseBoolFlag(allowAnyDirRaw);
        if (parsed === null) {
          console.error("--allow-any-dir 仅接受 true 或 false");
          return 2;
        }
        raw.allowAnyDir = parsed;
        changed.push(`allowAnyDir=${parsed}`);
      }

      saveConfig(home, raw, { allowHubUrl: true });
      console.log(`已保存远程服务配置：${changed.join("，")}`);
      console.log("提示：守护进程会在 3 秒内自动热加载并重连。");
      return 0;
    }
    console.error(HUB_USAGE);
    return 2;
  } catch (e) {
    if (e instanceof ConfigError) { console.error(e.message); return 2; }
    console.error(`操作失败：${String((e as Error).message ?? e)}`);
    return 1;
  }
}

const CHANNEL_USAGE = [
  "Usage:",
  "  claudedock channel status [--json]",
  "  claudedock channel set-feishu --app-id <cli_...> --app-secret <secret>",
  "  claudedock channel set-telegram --token <botToken> [--proxy <url>]",
  "  claudedock channel disable <feishu|telegram>",
  "  claudedock channel bind-code [--json]",
  "  claudedock channel unbind <feishu|telegram>",
].join("\n");

export async function cmdChannel(args: string[], flags: CliFlags, home = homeDir()): Promise<number> {
  const sub = (args[0] ?? "status").toLowerCase();
  try {
    if (sub === "status") {
      const st = loadChannelsState(home);
      if (flags.json) {
        const data: Record<string, { configured: boolean; bound: boolean; userName?: string }> = {};
        for (const n of CHANNEL_NAMES) {
          const b = st.bindings[n];
          data[n] = {
            configured: channelConfigured(home, n),
            bound: Boolean(b),
            ...(b?.userName ? { userName: b.userName } : {}),
          };
        }
        console.log(JSON.stringify(data));
        return 0;
      }
      for (const l of channelStatusLines(home)) console.log(l.trimStart());
      return 0;
    }
    if (sub === "set-feishu") {
      const appId = (strFlag(flags, "app-id") ?? "").trim();
      const appSecret = (strFlag(flags, "app-secret") ?? "").trim();
      if (!appId || !appSecret) {
        console.error("Usage: claudedock channel set-feishu --app-id <cli_...> --app-secret <secret>");
        return 2;
      }
      if (!/^cli_[A-Za-z0-9]+$/.test(appId)) {
        console.error("App ID 格式不对（应以 cli_ 开头）");
        return 2;
      }
      if (appSecret.length < 16) {
        console.error("App Secret 太短（至少 16 位）");
        return 2;
      }
      saveFeishuSetup(home, appId, appSecret);
      const code = createBindCode(home);
      const ttlMin = Math.round(BIND_CODE_TTL_MS / 60000);
      console.log(`已保存飞书应用（App ID: ${appId}，App Secret 不回显）。守护进程会在几秒内连接飞书。`);
      console.log(`绑定码：${code}（${ttlMin} 分钟内有效，在飞书给机器人发送：/bind ${code}）`);
      return 0;
    }
    if (sub === "set-telegram") {
      const token = (strFlag(flags, "token") ?? "").trim();
      const proxy = (strFlag(flags, "proxy") ?? "").trim();
      if (!token) {
        console.error("Usage: claudedock channel set-telegram --token <botToken> [--proxy <url>]");
        return 2;
      }
      if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
        console.error("Telegram 机器人令牌格式不对（应类似 123456789:AA…）");
        return 2;
      }
      if (proxy && !/^(https?|socks5h?):\/\/[^\s]+$/i.test(proxy)) {
        console.error("代理地址格式不对（应以 http://、https:// 或 socks5:// 开头）");
        return 2;
      }
      saveTelegramSetup(home, token, proxy);
      const code = createBindCode(home);
      const ttlMin = Math.round(BIND_CODE_TTL_MS / 60000);
      console.log(`已保存 Telegram 机器人配置（令牌不回显${proxy ? `，代理：${proxy}` : ""}）。守护进程会在几秒内连接 Telegram。`);
      console.log(`绑定码：${code}（${ttlMin} 分钟内有效，在 Telegram 给机器人发送：/bind ${code}）`);
      return 0;
    }
    if (sub === "disable") {
      const ch = parseChannelName(args[1]);
      if (!ch) {
        console.error("Usage: claudedock channel disable <feishu|telegram>");
        return 2;
      }
      const raw = loadRawConfig(home);
      raw.channels = { ...raw.channels, [ch]: { ...raw.channels[ch], enabled: false } };
      saveConfig(home, raw);
      console.log(`已禁用 ${CHANNEL_LABEL[ch]} 通道。`);
      return 0;
    }
    if (sub === "bind-code") {
      if (!CHANNEL_NAMES.some((n) => channelConfigured(home, n))) {
        console.error("尚未配置任何聊天应用，请先执行 channel set-feishu 或 channel set-telegram");
        return 1;
      }
      const code = createBindCode(home);
      const ttlMinutes = Math.round(BIND_CODE_TTL_MS / 60000);
      if (flags.json) {
        console.log(JSON.stringify({ code, ttlMinutes, command: `/bind ${code}` }));
        return 0;
      }
      console.log(`绑定码：${code}（${ttlMinutes} 分钟内有效，只能用一次）`);
      console.log(`在 Telegram 或飞书里给机器人发送：/bind ${code}`);
      return 0;
    }
    if (sub === "unbind") {
      const ch = parseChannelName(args[1]);
      if (!ch) {
        console.error("Usage: claudedock channel unbind <feishu|telegram>");
        return 2;
      }
      unbindChannel(home, ch);
      console.log(`已解除 ${CHANNEL_LABEL[ch]} 的绑定。`);
      return 0;
    }
    console.error(CHANNEL_USAGE);
    return 2;
  } catch (e) {
    if (e instanceof ConfigError) { console.error(e.message); return 2; }
    console.error(`操作失败：${String((e as Error).message ?? e)}`);
    return 1;
  }
}

export async function cmdSessions(flags: CliFlags, home = homeDir()): Promise<number> {
  const local = ensureLocal(home);
  if (!local.port) {
    if (flags.json) console.log("[]");
    else console.log("守护进程未运行（无活动会话）");
    return 0;
  }
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 2000);
    const r = await fetch(`http://127.0.0.1:${local.port}/local/sessions`, {
      headers: { "x-cd-secret": local.secret },
      signal: ctl.signal,
    });
    clearTimeout(timer);
    if (!r.ok) {
      if (flags.json) console.log("[]");
      else console.log("无法读取会话列表（请确认守护进程已升级到最新版）");
      return 1;
    }
    const body = (await r.json()) as { ok?: boolean; sessions?: SessionSummary[] };
    const sessions = Array.isArray(body.sessions) ? body.sessions : [];
    if (flags.json) {
      const enriched = sessions.map((s) => ({
        ...s,
        ...(process.platform !== "win32" ? { tmuxSession: `cd-${s.sessionId.slice(0, 8)}` } : {}),
      }));
      console.log(JSON.stringify(enriched));
      return 0;
    }
    if (sessions.length === 0) {
      console.log("当前没有活动会话。");
      return 0;
    }
    for (const s of sessions) {
      const phase = s.state?.phase ?? "unknown";
      const tmuxHint = process.platform !== "win32" ? `  tmux: cd-${s.sessionId.slice(0, 8)}` : "";
      const topic = s.topic ? `  「${s.topic}」` : "";
      console.log(`${s.sessionId}  [${phase}]  ${s.cwd}${tmuxHint}${topic}`);
    }
    return 0;
  } catch {
    if (flags.json) console.log("[]");
    else console.log("守护进程未运行（无活动会话）");
    return 0;
  }
}
