import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateVAPIDKeys } from "web-push";

export function sha256HexSync(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
/** 恒定时间比较（先哈希成定长再比）。移植旧项目 device-access.secretEquals。 */
export function secretEquals(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

export interface DeviceRecord { accessTokenHash: string; deviceKeyHash: string; name: string; updatedAt: number }
export interface PushSubRecord { endpoint: string; keys: { p256dh: string; auth: string }; createdAt: number }
export interface AuthData {
  version: 1;
  devices: Record<string, DeviceRecord>;
  vapid?: { publicKey: string; privateKey: string };
  push: Record<string, PushSubRecord[]>;
}
export interface PushSubscriptionInput { endpoint: string; keys: { p256dh: string; auth: string } }

function emptyData(): AuthData { return { version: 1, devices: {}, push: {} }; }

export class AuthStore {
  readonly dataDir: string;
  private file: string;
  private data: AuthData = emptyData();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.file = join(dataDir, "auth.json");
  }

  load(): AuthData {
    mkdirSync(this.dataDir, { recursive: true });
    if (existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<AuthData>;
        this.data = {
          version: 1,
          devices: parsed.devices ?? {},
          push: parsed.push ?? {},
          ...(parsed.vapid ? { vapid: parsed.vapid } : {}),
        };
      } catch { this.data = emptyData(); }
    } else {
      this.data = emptyData();
      this.persistSync();
    }
    return this.snapshot();
  }

  snapshot(): AuthData { return JSON.parse(JSON.stringify(this.data)) as AuthData; }

  private persistSync(): void {
    mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf8");
    renameSync(tmp, this.file);
  }
  private persist(): Promise<void> {
    this.writeChain = this.writeChain.then(() => this.persistSync());
    return this.writeChain;
  }

  async bindDevice(input: { deviceId: string; deviceKey: string; accessTokenHash: string; name: string }):
    Promise<{ ok: true; accessTokenChanged: boolean } | { ok: false; code: "device_key_mismatch" }> {
    if (!input.deviceKey) return { ok: false, code: "device_key_mismatch" };
    const keyHash = sha256HexSync(input.deviceKey);
    const existing = this.data.devices[input.deviceId];
    if (existing && !secretEquals(existing.deviceKeyHash, keyHash)) {
      return { ok: false, code: "device_key_mismatch" };
    }
    const accessTokenChanged = existing ? existing.accessTokenHash !== input.accessTokenHash : false;
    // accessTokenHash 唯一：从其他设备移除相同哈希
    for (const [id, rec] of Object.entries(this.data.devices)) {
      if (id !== input.deviceId && rec.accessTokenHash === input.accessTokenHash) {
        // 该设备失去此 token：置空哈希（空串永不匹配真实 token 的 sha256）
        rec.accessTokenHash = "";
        rec.updatedAt = Date.now();
      }
    }
    this.data.devices[input.deviceId] = {
      accessTokenHash: input.accessTokenHash, deviceKeyHash: keyHash,
      name: input.name, updatedAt: Date.now(),
    };
    await this.persist();
    return { ok: true, accessTokenChanged };
  }

  resolveAccessToken(token: string): string | undefined {
    if (!token) return undefined;
    const hash = sha256HexSync(token);
    for (const [id, rec] of Object.entries(this.data.devices)) {
      if (rec.accessTokenHash && secretEquals(rec.accessTokenHash, hash)) return id;
    }
    return undefined;
  }

  async getVapid(): Promise<{ publicKey: string; privateKey: string }> {
    if (!this.data.vapid) {
      this.data.vapid = generateVAPIDKeys();
      await this.persist();
    }
    return { ...this.data.vapid };
  }

  async addPush(deviceId: string, sub: PushSubscriptionInput): Promise<void> {
    const list = this.data.push[deviceId] ?? [];
    const rec: PushSubRecord = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, createdAt: Date.now() };
    const idx = list.findIndex((s) => s.endpoint === sub.endpoint);
    if (idx >= 0) list[idx] = rec; else list.push(rec);
    this.data.push[deviceId] = list;
    await this.persist();
  }
  async removePush(deviceId: string, endpoint: string): Promise<void> {
    const list = this.data.push[deviceId];
    if (!list) return;
    this.data.push[deviceId] = list.filter((s) => s.endpoint !== endpoint);
    await this.persist();
  }
  listPush(deviceId: string): PushSubRecord[] {
    return JSON.parse(JSON.stringify(this.data.push[deviceId] ?? [])) as PushSubRecord[];
  }
}

export async function loadAuthStore(dataDir: string): Promise<AuthStore> {
  const store = new AuthStore(dataDir);
  store.load();
  return store;
}
