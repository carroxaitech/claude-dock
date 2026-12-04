import { b64uDecode, b64uEncode } from "../util/b64u";

export class E2eError extends Error {
  constructor(message: string) { super(message); this.name = "E2eError"; }
}

async function importKey(key: string): Promise<CryptoKey> {
  let raw: Uint8Array;
  try { raw = b64uDecode(key); } catch { throw new E2eError("密钥不是合法 base64url"); }
  if (raw.length !== 32) throw new E2eError("密钥必须为 32 字节");
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export function generateE2eKey(): string {
  return b64uEncode(crypto.getRandomValues(new Uint8Array(32)));
}

export async function encrypt(key: string, deviceId: string, plaintext: string): Promise<string> {
  const k = await importKey(key);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource, additionalData: new TextEncoder().encode(deviceId) as BufferSource },
    k, new TextEncoder().encode(plaintext) as BufferSource,
  );
  return JSON.stringify({ e: 1, iv: b64uEncode(iv), ct: b64uEncode(new Uint8Array(ct)) });
}

export async function decrypt(key: string, deviceId: string, envelopeString: string): Promise<string> {
  let env: unknown;
  try { env = JSON.parse(envelopeString); } catch { throw new E2eError("信封不是 JSON"); }
  if (!env || typeof env !== "object" || (env as { e?: unknown }).e !== 1) throw new E2eError("信封版本无效");
  const { iv, ct } = env as { iv?: unknown; ct?: unknown };
  if (typeof iv !== "string" || typeof ct !== "string") throw new E2eError("信封字段无效");
  const k = await importKey(key);
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64uDecode(iv) as BufferSource, additionalData: new TextEncoder().encode(deviceId) as BufferSource },
      k, b64uDecode(ct) as BufferSource,
    );
    return new TextDecoder().decode(pt);
  } catch { throw new E2eError("解密失败"); }
}
