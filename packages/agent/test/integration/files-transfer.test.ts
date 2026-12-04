import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { unzipSync } from "fflate";
import { startStack, type Stack } from "./helpers";
import { loadIdentity } from "../../src/identity";
import { HubClient } from "../../../web/src/lib/hub-client";
import {
  downloadFile, downloadZip, fetchFileArtifacts, fetchFileList, fetchFileRoots, uploadFile,
} from "../../../web/src/lib/file-transfer";
import { uploadsDir } from "../../src/paths";
import { waitFor } from "../util";

let stack: Stack;
let client: HubClient;
let linkedRw: string;
let linkedRo: string;
let externalDir: string;
let hubFrames: string[] = [];

beforeAll(async () => {
  stack = await startStack({
    e2e: true,
    onHubFrame: (_dir, _kind, data) => { hubFrames.push(data); },
  });
  const baseDir = dirname(stack.workDir);
  linkedRw = join(baseDir, "linked-rw");
  linkedRo = join(baseDir, "linked-ro");
  externalDir = join(baseDir, "external-out");
  mkdirSync(linkedRw, { recursive: true });
  mkdirSync(linkedRo, { recursive: true });
  mkdirSync(externalDir, { recursive: true });

  // 写入带关联目录的新配置，触发守护进程热加载
  const cfgPath = join(stack.home, "config.json");
  const rawCfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
  rawCfg.linkedDirs = [
    { path: linkedRw, label: "关联工程", readOnly: false },
    { path: linkedRo, label: "只读资料", readOnly: true },
  ];
  writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));

  const id = loadIdentity(stack.home)!;
  client = new HubClient({
    getAuth: () => ({ t: id.accessToken, k: id.e2eKey }),
    wsUrl: `${stack.hub.url.replace("http://", "ws://")}/ws`,
  });
  client.connect();
  await waitFor(async () => {
    try {
      const r = await fetchFileRoots(client);
      return r.roots.some((x) => x.kind === "linked");
    } catch { return false; }
  }, 10_000);
}, 30_000);

afterAll(async () => {
  client?.disconnect();
  await stack?.stop();
});

test("R12 E2EE 分片下载与上传（多片流控 + 校验和 + 关联目录 + Hub 全程密文）", async () => {
  // 1. 准备超过 3 个分片（> 500 KiB）的二进制测试文件，放在关联目录中
  const bigBytes = randomBytes(520 * 1024);
  const bigSha = createHash("sha256").update(bigBytes).digest("hex");
  const bigPath = join(linkedRw, "artifact-big.bin");
  writeFileSync(bigPath, bigBytes);

  // 2. 列出根目录与目录条目
  const roots = await fetchFileRoots(client);
  expect(roots.roots.some((r) => r.kind === "linked" && r.label.includes("关联工程"))).toBe(true);
  expect(roots.roots.some((r) => r.kind === "uploads")).toBe(true);

  const listed = await fetchFileList(client, linkedRw);
  expect(listed.error).toBeUndefined();
  expect(listed.readOnly).toBe(false);
  expect(listed.entries.some((e) => e.name === "artifact-big.bin")).toBe(true);

  // 3. 分片下载并核对字节与 SHA-256
  hubFrames = [];
  const dlPercents: number[] = [];
  const dl = await downloadFile(client, bigPath, { onProgress: (p) => dlPercents.push(p.percent) });
  expect(dl.size).toBe(bigBytes.byteLength);
  expect(dl.sha256).toBe(bigSha);
  expect(Buffer.compare(Buffer.from(dl.bytes), bigBytes)).toBe(0);
  expect(dlPercents.at(-1)).toBe(100);
  // 验证经过 Hub 的所有帧都是加密信封（无明文）
  expect(hubFrames.length).toBeGreaterThan(4);
  for (const frame of hubFrames) {
    const o = JSON.parse(frame) as Record<string, unknown>;
    expect(o.e).toBe(1);
    expect(typeof o.iv).toBe("string");
    expect(typeof o.ct).toBe("string");
  }

  // 4. 分片上传到默认 uploads 收件箱（> 450 KiB，跨 3 片）
  const upBytes = randomBytes(450 * 1024);
  const upSha = createHash("sha256").update(upBytes).digest("hex");
  const upRes = await uploadFile(client, {
    name: "phone-shot.png",
    size: upBytes.byteLength,
    type: "image/png",
    arrayBuffer: async () => upBytes.buffer.slice(upBytes.byteOffset, upBytes.byteOffset + upBytes.byteLength) as ArrayBuffer,
  });
  expect(upRes.path.startsWith(uploadsDir(stack.home))).toBe(true);
  expect(upRes.sha256).toBe(upSha);
  expect(existsSync(upRes.path)).toBe(true);
  expect(Buffer.compare(readFileSync(upRes.path), upBytes)).toBe(0);
  // 不应残留 .part 文件
  const dayDir = join(upRes.path, "..");
  expect(readdirSync(dayDir).some((n) => n.endsWith(".part"))).toBe(false);

  // 5. 上传到关联目录（可写）+ 同名自动加 (1)；上传到只读关联目录被拒绝
  const smallBuf = new TextEncoder().encode("hello linked");
  const mkFile = (name: string) => ({
    name, size: smallBuf.byteLength, type: "text/plain",
    arrayBuffer: async () => smallBuf.buffer.slice(smallBuf.byteOffset, smallBuf.byteOffset + smallBuf.byteLength) as ArrayBuffer,
  });
  const firstUp = await uploadFile(client, mkFile("note.md"), { targetDir: linkedRw });
  const secondUp = await uploadFile(client, mkFile("note.md"), { targetDir: linkedRw });
  expect(firstUp.name).toBe("note.md");
  expect(secondUp.name).toBe("note (1).md");

  await expect(uploadFile(client, mkFile("denied.md"), { targetDir: linkedRo })).rejects.toThrow(/只读/);
}, 30_000);

test("R12 跨目录产物注入 + 多文件 ZIP 打包下载", async () => {
  const mdInWork = join(stack.workDir, "summary.md");
  const mdInExternal = join(externalDir, "deep-report.md");
  writeFileSync(mdInWork, "# 摘要\n工作区产物");
  writeFileSync(mdInExternal, "# 外部产物\n跨目录生成");

  // 模拟会话宿主上报外部产物
  stack.daemon.files.ingestArtifacts("sess-zip", [{
    path: mdInExternal, name: "deep-report.md", dir: externalDir, dirLabel: "external-out",
    ext: ".md", size: readFileSync(mdInExternal).byteLength, mtime: Date.now(),
    action: "created", scope: "external", exists: true, sessionId: "sess-zip",
  }], true);

  const arts = await fetchFileArtifacts(client, "sess-zip");
  expect(arts.some((a) => a.path === mdInExternal && a.scope === "external")).toBe(true);

  const zipRes = await downloadZip(client, [mdInWork, mdInExternal], { name: "results.zip", sessionId: "sess-zip" });
  expect(zipRes.name).toBe("results.zip");
  const unpacked = unzipSync(zipRes.bytes);
  expect(new TextDecoder().decode(unpacked["summary.md"]!)).toContain("工作区产物");
  expect(new TextDecoder().decode(unpacked["deep-report.md"]!)).toContain("跨目录生成");
}, 20_000);

test("R12 手机相册切回场景：WebSocket 断线重连瞬间立即发起上传，自动等待就绪并成功落盘", async () => {
  // 模拟手机切到相册后连接刚断开并正在重连，此时 <input type=file> 立刻触发 uploadFile
  client.forceReconnect();
  const imgBytes = randomBytes(64 * 1024);
  const imgSha = createHash("sha256").update(imgBytes).digest("hex");
  const up = await uploadFile(client, {
    name: "mobile-gallery.jpg",
    size: imgBytes.byteLength,
    type: "image/jpeg",
    arrayBuffer: async () => imgBytes.buffer.slice(imgBytes.byteOffset, imgBytes.byteOffset + imgBytes.byteLength) as ArrayBuffer,
  });
  expect(up.sha256).toBe(imgSha);
  expect(existsSync(up.path)).toBe(true);
  expect(Buffer.compare(readFileSync(up.path), imgBytes)).toBe(0);
}, 20_000);
