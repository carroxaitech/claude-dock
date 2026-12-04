/**
 * 飞书长连接的帧编解码（P19-S9）：protobuf（proto2）消息 pbbp2.Frame，字段号取自官方 Go SDK（ws/model.go）：
 *   1 SeqID uint64、2 LogID uint64、3 service int32、4 method int32（0 控制 / 1 数据）、
 *   5 headers repeated Header{1 key string, 2 value string}、6 payload_encoding string、7 payload_type string、
 *   8 payload bytes、9 LogIDNew string。
 * 1–4 为 required，编码时总是写出；解码时跳过不认识的字段。
 */

export interface PbHeader { key: string; value: string }
export interface PbFrame {
  seqId: bigint; logId: bigint; service: number; method: number;
  headers: PbHeader[];
  payloadEncoding?: string; payloadType?: string; payload?: Uint8Array; logIdNew?: string;
}
export const FRAME_CONTROL = 0;
export const FRAME_DATA = 1;

const te = new TextEncoder();
const td = new TextDecoder();

function writeVarint(out: number[], v: bigint): void {
  let x = BigInt.asUintN(64, v);
  while (x >= 0x80n) { out.push(Number((x & 0x7fn) | 0x80n)); x >>= 7n; }
  out.push(Number(x));
}
function writeTag(out: number[], field: number, wire: number): void { writeVarint(out, BigInt((field << 3) | wire)); }
function writeBytes(out: number[], field: number, b: Uint8Array): void {
  writeTag(out, field, 2); writeVarint(out, BigInt(b.length));
  for (const x of b) out.push(x);
}

export function encodeFrame(f: PbFrame): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  writeTag(out, 1, 0); writeVarint(out, f.seqId);
  writeTag(out, 2, 0); writeVarint(out, f.logId);
  writeTag(out, 3, 0); writeVarint(out, BigInt(f.service));
  writeTag(out, 4, 0); writeVarint(out, BigInt(f.method));
  for (const h of f.headers) {
    const inner: number[] = [];
    writeBytes(inner, 1, te.encode(h.key));
    writeBytes(inner, 2, te.encode(h.value));
    writeBytes(out, 5, Uint8Array.from(inner));
  }
  if (f.payloadEncoding !== undefined) writeBytes(out, 6, te.encode(f.payloadEncoding));
  if (f.payloadType !== undefined) writeBytes(out, 7, te.encode(f.payloadType));
  if (f.payload !== undefined) writeBytes(out, 8, f.payload);
  if (f.logIdNew !== undefined) writeBytes(out, 9, te.encode(f.logIdNew));
  return Uint8Array.from(out);
}

class Reader {
  pos = 0;
  constructor(private b: Uint8Array) {}
  get done(): boolean { return this.pos >= this.b.length; }
  varint(): bigint {
    let shift = 0n; let v = 0n;
    for (;;) {
      if (this.pos >= this.b.length) throw new Error("truncated varint");
      const byte = this.b[this.pos++]!;
      v |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return v;
      shift += 7n;
      if (shift > 70n) throw new Error("varint too long");
    }
  }
  bytes(): Uint8Array {
    const n = Number(this.varint());
    if (this.pos + n > this.b.length) throw new Error("truncated bytes");
    const out = this.b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 2) this.bytes();
    else if (wire === 1) this.pos += 8;
    else if (wire === 5) this.pos += 4;
    else throw new Error(`unsupported wire type ${wire}`);
  }
}

const toInt32 = (v: bigint) => Number(BigInt.asIntN(32, v));

export function decodeFrame(buf: Uint8Array): PbFrame {
  const r = new Reader(buf);
  const f: PbFrame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [] };
  while (!r.done) {
    const tag = Number(r.varint());
    const field = tag >> 3; const wire = tag & 7;
    if (field === 1 && wire === 0) f.seqId = r.varint();
    else if (field === 2 && wire === 0) f.logId = r.varint();
    else if (field === 3 && wire === 0) f.service = toInt32(r.varint());
    else if (field === 4 && wire === 0) f.method = toInt32(r.varint());
    else if (field === 5 && wire === 2) {
      const hr = new Reader(r.bytes());
      const h: PbHeader = { key: "", value: "" };
      while (!hr.done) {
        const t = Number(hr.varint());
        if ((t >> 3) === 1 && (t & 7) === 2) h.key = td.decode(hr.bytes());
        else if ((t >> 3) === 2 && (t & 7) === 2) h.value = td.decode(hr.bytes());
        else hr.skip(t & 7);
      }
      f.headers.push(h);
    } else if (field === 6 && wire === 2) f.payloadEncoding = td.decode(r.bytes());
    else if (field === 7 && wire === 2) f.payloadType = td.decode(r.bytes());
    else if (field === 8 && wire === 2) f.payload = Uint8Array.from(r.bytes());
    else if (field === 9 && wire === 2) f.logIdNew = td.decode(r.bytes());
    else r.skip(wire);
  }
  return f;
}

export function header(f: PbFrame, key: string): string | undefined {
  return f.headers.find((h) => h.key === key)?.value;
}

/** 分片重组（官方 SDK 的 combine：seq 从 0 开始，缓存按 message_id，5 秒过期） */
export class FrameAssembler {
  private cache = new Map<string, { parts: (Uint8Array | null)[]; at: number }>();
  constructor(private ttlMs = 5000, private now: () => number = Date.now) {}
  /** 返回完整负载；还缺分片时返回 null */
  push(f: PbFrame): Uint8Array | null {
    const payload = f.payload ?? new Uint8Array();
    const sum = Number.parseInt(header(f, "sum") ?? "1", 10) || 1;
    const seq = Number.parseInt(header(f, "seq") ?? "0", 10) || 0;
    const id = header(f, "message_id") ?? "";
    if (sum <= 1 || !id) return payload;
    if (seq < 0 || seq >= sum) return null;
    const t = this.now();
    for (const [k, v] of this.cache) if (t - v.at > this.ttlMs) this.cache.delete(k);
    let e = this.cache.get(id);
    if (!e || e.parts.length !== sum) { e = { parts: new Array(sum).fill(null), at: t }; this.cache.set(id, e); }
    e.parts[seq] = payload;
    e.at = t;
    if (e.parts.some((p) => !p || p.length === 0)) return null;
    this.cache.delete(id);
    const total = e.parts.reduce((n, p) => n + p!.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of e.parts) { out.set(p!, off); off += p!.length; }
    return out;
  }
}
