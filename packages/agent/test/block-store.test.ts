import { test, expect } from "bun:test";
import { BlockStore } from "../src/session/block-store";
import type { Block } from "@claudedock/shared";

function user(id: string, text: string): Omit<Extract<Block, { kind: "user" }>, "seq" | "order"> {
  return { id, ts: 1000, kind: "user", text, origin: "pc" };
}
test("seq/order 分配与更新保留 order", () => {
  const s = new BlockStore();
  const a = s.upsert(user("a", "hi"));
  const b = s.upsert(user("b", "yo"));
  expect(a.seq).toBe(1); expect(a.order).toBe(1);
  expect(b.seq).toBe(2); expect(b.order).toBe(2);
  const a2 = s.upsert(user("a", "hi2"));
  expect(a2.seq).toBe(3); expect(a2.order).toBe(1);
  expect(s.lastSeq).toBe(3);
  expect(s.all().map((x) => x.id)).toEqual(["a", "b"]);
});
test("since 增量与 reset 判定", () => {
  const s = new BlockStore({ maxBlocks: 3 });
  for (let i = 1; i <= 5; i++) s.upsert(user(`b${i}`, `t${i}`));
  // 已淘汰 b1(seq1),b2(seq2)
  expect(s.size).toBe(3);
  const inc = s.since(3);
  expect(inc.reset).toBe(false);
  expect(inc.blocks.map((b) => b.seq)).toEqual([4, 5]);
  const rst = s.since(1);
  expect(rst.reset).toBe(true);
  expect(rst.blocks.map((b) => b.id)).toEqual(["b3", "b4", "b5"]);
  expect(s.since(5).blocks).toEqual([]);
});
test("完整结果 LRU 淘汰与总量上限", () => {
  const s = new BlockStore({ maxFullBytes: 10 });
  s.putFull("a", "12345");
  s.putFull("b", "12345");
  expect(s.getFull("a")).toBe("12345"); // touch a，b 变最旧
  s.putFull("c", "12345");
  expect(s.getFull("b")).toBeUndefined();
  expect(s.getFull("a")).toBe("12345");
  expect(s.getFull("c")).toBe("12345");
  expect(s.fullTotalBytes).toBe(10);
});
