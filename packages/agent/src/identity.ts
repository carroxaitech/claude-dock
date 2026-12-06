import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { atomicWriteFileSync } from "./atomic-write";
import { identityPath, localPath, stateDir } from "./paths";
import { runHidden } from "./proc";

export interface Identity {
  deviceId: string; deviceKey: string; accessToken: string; e2eKey: string; fingerprint: string;
}
export interface LocalState { port: number; secret: string }
const hex64 = /^[0-9a-f]{64}$/;
const deviceIdRe = /^pc-[0-9a-f]{32}$/;
export function sha256HexSync(v: string): string { return createHash("sha256").update(v, "utf8").digest("hex"); }
function randHex(bytes: number): string { return randomBytes(bytes).toString("hex"); }
function isB64u32(v: unknown): v is string {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]+$/.test(v)) return false;
  try {
    const pad = v.length % 4 === 0 ? "" : "=".repeat(4 - (v.length % 4));
    return Buffer.from(v.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64").length === 32;
  } catch { return false; }
}
function b64u(buf: Buffer): string { return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function newField<K extends keyof Identity>(k: K): Identity[K] {
  if (k === "deviceId") return `pc-${randHex(16)}` as Identity[K];
  if (k === "e2eKey") return b64u(randomBytes(32)) as Identity[K];
  return randHex(32) as Identity[K]; // deviceKey/accessToken/fingerprint 均 64hex
}
function validField(k: keyof Identity, v: unknown): boolean {
  if (k === "deviceId") return typeof v === "string" && deviceIdRe.test(v);
  if (k === "e2eKey") return isB64u32(v);
  return typeof v === "string" && hex64.test(v);
}
/** 指纹：Windows 为 sha256("<MachineGuid>|<UserSID>")；Linux/macOS 为 sha256("<machine-id>|<hostname>|<username>") */
export function computeFingerprint(run: (cmd: string[]) => string = defaultRun, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") {
    let mid = "";
    for (const p of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      try { if (existsSync(p)) { mid = readFileSync(p, "utf8").trim(); if (mid) break; } } catch { /* ignore */ }
    }
    const host = hostname() || "unknown";
    let user = process.env.USER ?? "";
    try { user = userInfo().username || user; } catch { /* ignore */ }
    return sha256HexSync(`${mid || host}|${host}|${user || "unknown"}`);
  }
  let guid = "";
  try { const out = run(["reg", "query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"]); const m = out.match(/MachineGuid\s+REG_\w+\s+(\S+)/); guid = m?.[1] ?? ""; } catch { /* fallback */ }
  if (!guid) guid = process.env.COMPUTERNAME ?? "unknown";
  let sid = "";
  try { const out = run(["whoami", "/user", "/fo", "csv", "/nh"]); sid = (out.trim().split(",")[1] ?? "").replace(/"/g, "").trim(); } catch { /* fallback */ }
  if (!sid) sid = process.env.USERNAME ?? "unknown";
  return sha256HexSync(`${guid}|${sid}`);
}
function defaultRun(cmd: string[]): string {
  return runHidden(cmd).stdout;
}
function atomicWrite(file: string, text: string): void {
  atomicWriteFileSync(file, text);
}
const FIELDS: (keyof Identity)[] = ["deviceId", "deviceKey", "accessToken", "e2eKey", "fingerprint"];
export function ensureIdentity(home: string, opts: { fingerprint?: string } = {}): Identity {
  const file = identityPath(home);
  const fp = opts.fingerprint ?? computeFingerprint();
  let existing: Partial<Record<keyof Identity, unknown>> | null = null;
  if (existsSync(file)) {
    try { existing = JSON.parse(readFileSync(file, "utf8")); } catch { existing = null; }
  }
  let id: Identity;
  if (!existing || existing.fingerprint !== fp) {
    // 文件不存在或指纹不一致：重新生成全部字段
    id = { deviceId: newField("deviceId"), deviceKey: newField("deviceKey"), accessToken: newField("accessToken"), e2eKey: newField("e2eKey"), fingerprint: fp };
  } else {
    id = { ...(existing as Identity) };
    for (const k of FIELDS) if (!validField(k, id[k])) (id as unknown as Record<string, unknown>)[k] = k === "fingerprint" ? fp : newField(k);
  }
  mkdirSync(stateDir(home), { recursive: true });
  atomicWrite(file, JSON.stringify(id, null, 2));
  return id;
}
export function loadIdentity(home: string): Identity | null {
  const file = identityPath(home);
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, "utf8")) as Identity; } catch { return null; }
}
/** pair --rotate：只重新生成 accessToken 与 e2eKey */
export function rotateIdentity(home: string, opts: { fingerprint?: string } = {}): Identity {
  const id = ensureIdentity(home, opts);
  const next: Identity = { ...id, accessToken: newField("accessToken"), e2eKey: newField("e2eKey") };
  atomicWrite(identityPath(home), JSON.stringify(next, null, 2));
  return next;
}
export function ensureLocal(home: string): LocalState {
  const file = localPath(home);
  let existing: Partial<LocalState> | null = null;
  if (existsSync(file)) { try { existing = JSON.parse(readFileSync(file, "utf8")); } catch { existing = null; } }
  const local: LocalState = {
    port: existing && typeof existing.port === "number" && Number.isFinite(existing.port) ? existing.port : 0,
    secret: existing && typeof existing.secret === "string" && hex64.test(existing.secret) ? existing.secret : randHex(32),
  };
  mkdirSync(stateDir(home), { recursive: true });
  atomicWrite(file, JSON.stringify(local, null, 2));
  return local;
}
export function saveLocal(home: string, local: LocalState): void { atomicWrite(localPath(home), JSON.stringify(local, null, 2)); }
