import type { Block } from "@claudedock/shared";

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
export type BlockInput = DistributiveOmit<Block, "seq" | "order">;
const enc = new TextEncoder();
function byteLen(s: string): number { return enc.encode(s).length; }

export interface BlockStoreOptions { maxBlocks?: number; maxFullBytes?: number }

export class BlockStore {
  private blocks = new Map<string, Block>();
  private seqCounter = 0;
  private orderCounter = 0;
  private evictedMax = 0;
  private full = new Map<string, string>();
  private fullBytes = 0;
  private maxBlocks: number;
  private maxFullBytes: number;
  constructor(opts: BlockStoreOptions = {}) {
    this.maxBlocks = opts.maxBlocks ?? 2000;
    this.maxFullBytes = opts.maxFullBytes ?? 50 * 1024 * 1024;
  }
  get lastSeq(): number { return this.seqCounter; }
  get size(): number { return this.blocks.size; }
  get evictedMaxSeq(): number { return this.evictedMax; }
  get fullTotalBytes(): number { return this.fullBytes; }

  upsert(input: BlockInput): Block {
    const existing = this.blocks.get(input.id);
    const order = existing ? existing.order : ++this.orderCounter;
    const seq = ++this.seqCounter;
    const block = { ...input, seq, order } as Block;
    this.blocks.set(input.id, block);
    if (!existing) this.evictIfNeeded();
    return block;
  }
  private evictIfNeeded(): void {
    while (this.blocks.size > this.maxBlocks) {
      let oldest: Block | undefined;
      for (const b of this.blocks.values()) if (!oldest || b.order < oldest.order) oldest = b;
      if (!oldest) break;
      this.blocks.delete(oldest.id);
      if (oldest.seq > this.evictedMax) this.evictedMax = oldest.seq;
      // 一并淘汰其完整结果
      const f = this.full.get(oldest.id);
      if (f !== undefined) { this.fullBytes -= byteLen(f); this.full.delete(oldest.id); }
    }
  }
  get(id: string): Block | undefined { return this.blocks.get(id); }
  all(): Block[] { return [...this.blocks.values()].sort((a, b) => a.order - b.order); }
  since(lastSeq: number): { reset: boolean; blocks: Block[] } {
    if (lastSeq < this.evictedMax) return { reset: true, blocks: this.all() };
    const blocks = [...this.blocks.values()].filter((b) => b.seq > lastSeq).sort((a, b) => a.seq - b.seq);
    return { reset: false, blocks };
  }
  putFull(blockId: string, content: string): void {
    const old = this.full.get(blockId);
    if (old !== undefined) { this.fullBytes -= byteLen(old); this.full.delete(blockId); }
    // 单条超过上限时只保留尾部（按字节截断近似：保留末尾字符直到不超）
    let stored = content;
    if (byteLen(stored) > this.maxFullBytes) {
      // 从末尾保留
      while (stored.length && byteLen(stored) > this.maxFullBytes) stored = stored.slice(Math.ceil(stored.length / 4) || 1);
    }
    this.full.set(blockId, stored);
    this.fullBytes += byteLen(stored);
    while (this.fullBytes > this.maxFullBytes && this.full.size > 0) {
      const firstKey = this.full.keys().next().value as string;
      if (firstKey === blockId && this.full.size === 1) break;
      const v = this.full.get(firstKey)!;
      this.fullBytes -= byteLen(v);
      this.full.delete(firstKey);
      if (firstKey === blockId) break;
    }
  }
  getFull(blockId: string): string | undefined {
    const v = this.full.get(blockId);
    if (v === undefined) return undefined;
    // LRU touch
    this.full.delete(blockId); this.full.set(blockId, v);
    return v;
  }
  hasFull(blockId: string): boolean { return this.full.has(blockId); }
}
