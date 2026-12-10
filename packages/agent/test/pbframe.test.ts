import { test, expect } from "bun:test";
import { decodeFrame, encodeFrame, FrameAssembler, header } from "../src/daemon/channels/pbframe";
import { feishuCard } from "../src/daemon/channels/feishu";

test("P19-S9 帧编码与手算的 protobuf 字节一致", () => {
  const bytes = encodeFrame({ seqId: 1n, logId: 2n, service: 7, method: 1, headers: [{ key: "type", value: "event" }], payload: new TextEncoder().encode("hi") });
  const expected = [
    0x08, 0x01, 0x10, 0x02, 0x18, 0x07, 0x20, 0x01,
    0x2a, 0x0d, 0x0a, 0x04, ..."type".split("").map((c) => c.charCodeAt(0)), 0x12, 0x05, ..."event".split("").map((c) => c.charCodeAt(0)),
    0x42, 0x02, 0x68, 0x69,
  ];
  expect([...bytes]).toEqual(expected);
});

test("P19-S9 帧往返：大于 2^53 的 id、全部可选字段、跳过不认识的字段", () => {
  const f = { seqId: 18446744073709551615n, logId: 9007199254740993n, service: 123, method: 0, headers: [{ key: "type", value: "pong" }, { key: "中文", value: "值" }], payloadEncoding: "json", payloadType: "text", payload: new Uint8Array([0, 255, 1]), logIdNew: "abc" };
  const back = decodeFrame(encodeFrame(f));
  expect(back).toEqual(f);
  const withUnknown = new Uint8Array([...encodeFrame({ seqId: 5n, logId: 6n, service: 1, method: 1, headers: [] }), 0x50, 0x2a, 0x5a, 0x01, 0x78]);
  const d = decodeFrame(withUnknown);
  expect(d.seqId).toBe(5n);
  expect(d.headers).toEqual([]);
  expect(header(back, "type")).toBe("pong");
});

test("P19-S9 分片重组：seq 从 0 开始，乱序到达，缺片返回 null，超时丢弃", () => {
  let now = 0;
  const a = new FrameAssembler(5000, () => now);
  const part = (seq: number, s: string, id = "m1") => ({ seqId: 0n, logId: 0n, service: 0, method: 1, headers: [{ key: "sum", value: "3" }, { key: "seq", value: String(seq) }, { key: "message_id", value: id }], payload: new TextEncoder().encode(s) });
  expect(a.push(part(2, "C"))).toBeNull();
  expect(a.push(part(0, "A"))).toBeNull();
  expect(new TextDecoder().decode(a.push(part(1, "B"))!)).toBe("ABC");
  expect(a.push(part(3, "X"))).toBeNull();
  expect(a.push(part(0, "A", "m2"))).toBeNull();
  now = 6000;
  expect(a.push(part(1, "B", "m2"))).toBeNull();
  const single = { seqId: 0n, logId: 0n, service: 0, method: 1, headers: [], payload: new TextEncoder().encode("whole") };
  expect(new TextDecoder().decode(a.push(single)!)).toBe("whole");
});

test("P19-S9 消息卡片：纯文本 + 按钮行，可改写（update_multi）", () => {
  const c = feishuCard({ text: "选一个", buttons: [[{ text: "Red", data: "1" }, { text: "Blue", data: "2" }]] }) as { schema: string; config: Record<string, unknown>; body: { elements: Record<string, any>[] } };
  expect(c.schema).toBe("2.0");
  expect(c.config.update_multi).toBe(true);
  const elements = c.body.elements;
  expect(elements[0]).toEqual({ tag: "div", text: { tag: "plain_text", content: "选一个" } });
  // 双按钮行走 column_set 横向并排，回调值在每个 column 的 button behaviors 里
  const cols = elements[1]!.columns as Array<{ elements: Array<{ behaviors: Array<{ value: { d: string } }> }> }>;
  expect(cols.map((col) => col.elements[0]!.behaviors[0]!.value.d)).toEqual(["1", "2"]);
});
