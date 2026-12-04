import { describe, expect, test } from "bun:test";
import { FILE_LIMITS, parseAgentMsg, parseBrowserMsg } from "../src/index";

describe("R12 文件协议 Schema 校验", () => {
  test("所有新增 BrowserMsg 合法载荷均通过校验", () => {
    const msgs = [
      { type: "file.roots", v: 1, reqId: "r1", sessionId: "s1" },
      { type: "file.list", v: 1, reqId: "r2", path: "D:\\Project" },
      { type: "file.artifacts", v: 1, reqId: "r3" },
      { type: "file.download.start", v: 1, reqId: "r4", transferId: "t1", path: "D:\\Project\\a.md" },
      { type: "file.download.zip", v: 1, reqId: "r5", transferId: "t2", paths: ["D:\\a.md", "D:\\b.png"], name: "pack.zip" },
      { type: "file.upload.start", v: 1, reqId: "r6", transferId: "t3", name: "shot.png", size: 1024, mime: "image/png" },
      { type: "file.chunk", v: 1, transferId: "t3", seq: 0, data: "AQID" },
      { type: "file.chunk.ack", v: 1, transferId: "t1", seq: 0 },
      { type: "file.cancel", v: 1, transferId: "t1", reason: "user_cancel" },
    ];
    for (const m of msgs) {
      const r = parseBrowserMsg(m);
      expect(r.ok).toBe(true);
    }
  });

  test("所有新增 AgentMsg 合法载荷均通过校验", () => {
    const msgs = [
      {
        type: "artifacts", v: 1, sessionId: "s1", reset: false,
        items: [{
          path: "D:\\Work\\out.md", name: "out.md", dir: "D:\\Work", dirLabel: "Work",
          ext: ".md", size: 128, mtime: Date.now(), action: "created", scope: "linked", exists: true,
        }],
      },
      {
        type: "file.roots.result", v: 1, reqId: "r1",
        roots: [{ id: "work:1", kind: "work", label: "Project", path: "D:\\Project" }],
        allowAnyDir: false, maxFileBytes: FILE_LIMITS.MAX_FILE_BYTES,
      },
      {
        type: "file.list.result", v: 1, reqId: "r2", path: "D:\\Project", parent: null, readOnly: false,
        entries: [{ name: "a.md", path: "D:\\Project\\a.md", isDir: false, size: 10, mtime: 1000, ext: ".md" }],
      },
      { type: "file.artifacts.result", v: 1, reqId: "r3", items: [] },
      {
        type: "file.transfer.meta", v: 1, reqId: "r4", transferId: "t1", direction: "download",
        name: "a.md", path: "D:\\Project\\a.md", size: 10, mime: "text/markdown", chunkSize: FILE_LIMITS.CHUNK_BYTES, totalChunks: 1,
      },
      { type: "file.chunk", v: 1, transferId: "t1", seq: 0, data: "aGVsbG8" },
      { type: "file.chunk.ack", v: 1, transferId: "t3", seq: 0 },
      { type: "file.transfer.done", v: 1, transferId: "t1", path: "D:\\Project\\a.md", name: "a.md", size: 10, sha256: "abc" },
      { type: "file.transfer.error", v: 1, reqId: "r4", transferId: "t1", code: "forbidden", message: "无权访问" },
    ];
    for (const m of msgs) {
      const r = parseAgentMsg(m);
      expect(r.ok).toBe(true);
    }
  });

  test("超限上传大小与超大分片被协议层拒绝", () => {
    const tooBig = parseBrowserMsg({
      type: "file.upload.start", v: 1, reqId: "r1", transferId: "t1",
      name: "huge.bin", size: FILE_LIMITS.MAX_FILE_BYTES + 1,
    });
    expect(tooBig.ok).toBe(false);

    const bigChunk = parseBrowserMsg({
      type: "file.chunk", v: 1, transferId: "t1", seq: 0, data: "A".repeat(FILE_LIMITS.MAX_CHUNK_B64_LEN + 10),
    });
    expect(bigChunk.ok).toBe(false);
  });
});
