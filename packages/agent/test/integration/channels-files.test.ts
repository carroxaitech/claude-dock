import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { startStack, type Stack } from "./helpers";
import { createBindCode } from "../../src/daemon/channels/store";
import { encodeFrame, FRAME_DATA } from "../../src/daemon/channels/pbframe";
import { DEFAULT_UPLOAD_INSTRUCTION } from "../../src/daemon/files/uploads";
import { uploadsDir } from "../../src/paths";
import { waitFor } from "../util";

const TG_TOKEN = "987654321:FAKE-tg-file-token-abcdefghijklmnop";
const TG_OWNER = 5151;
const FS_APP = "cli_filetest001";
const FS_SECRET = "secret_filetest_abcdefghijkl";
const FS_OWNER = "ou_fileowner";
const FS_CHAT = "oc_filechat";

/** 本地模拟 Telegram Bot API（支持 getUpdates / getFile / /file/bot... / sendPhoto / sendDocument） */
function fakeTgServer() {
  const updates: Record<string, any>[] = [];
  const textCalls: Array<{ method: string; body: Record<string, any> }> = [];
  const fileUploads: Array<{ method: string; fileName: string; bytes: Uint8Array }> = [];
  const filesById = new Map<string, { file_path: string; bytes: Uint8Array }>();
  let nextUpdate = 1;
  let msgId = 2000;
  let inMsg = 1;
  let cbSeq = 0;

  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      // 下载文件路由：/file/bot<token>/<file_path>
      const fm = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname);
      if (fm && decodeURIComponent(fm[1]!) === TG_TOKEN) {
        const fpath = fm[2]!;
        for (const item of filesById.values()) {
          if (item.file_path === fpath) return new Response(Buffer.from(item.bytes), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname);
      if (!m || decodeURIComponent(m[1]!) !== TG_TOKEN) return Response.json({ ok: false, error_code: 401 }, { status: 401 });
      const method = m[2]!;
      const ct = req.headers.get("content-type") ?? "";
      if (ct.includes("multipart/form-data")) {
        const fd = await req.formData();
        const fileField = (fd.get("document") ?? fd.get("photo")) as File | null;
        const ab = fileField ? await fileField.arrayBuffer() : new ArrayBuffer(0);
        fileUploads.push({ method, fileName: fileField?.name ?? "", bytes: new Uint8Array(ab) });
        return Response.json({ ok: true, result: { message_id: ++msgId } });
      }
      const body = await req.json() as Record<string, any>;
      if (method === "getUpdates") {
        const deadline = Date.now() + Number(body.timeout ?? 0) * 1000;
        for (;;) {
          const pending = updates.filter((u) => u.update_id >= Number(body.offset ?? 0));
          if (pending.length || Date.now() >= deadline) return Response.json({ ok: true, result: pending });
          await Bun.sleep(20);
        }
      }
      if (method === "getFile") {
        const item = filesById.get(String(body.file_id));
        if (!item) return Response.json({ ok: false, error_code: 404 });
        return Response.json({ ok: true, result: { file_id: body.file_id, file_path: item.file_path, file_size: item.bytes.byteLength } });
      }
      textCalls.push({ method, body });
      if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: ++msgId } });
      return Response.json({ ok: true, result: true });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    textCalls,
    fileUploads,
    registerRemoteFile: (fileId: string, filePath: string, bytes: Uint8Array) => filesById.set(fileId, { file_path: filePath, bytes }),
    sendText: (user: number, text: string) => updates.push({ update_id: nextUpdate++, message: { message_id: inMsg++, text, from: { id: user, username: "tgowner" }, chat: { id: user } } }),
    sendPhoto: (user: number, fileId: string, size: number, caption?: string) => updates.push({
      update_id: nextUpdate++,
      message: { message_id: inMsg++, photo: [{ file_id: fileId, file_size: size }], ...(caption ? { caption } : {}), from: { id: user, username: "tgowner" }, chat: { id: user } },
    }),
    sendDoc: (user: number, fileId: string, fileName: string, size: number) => updates.push({
      update_id: nextUpdate++,
      message: { message_id: inMsg++, document: { file_id: fileId, file_name: fileName, file_size: size, mime_type: "text/markdown" }, from: { id: user, username: "tgowner" }, chat: { id: user } },
    }),
    press: (user: number, data: string, messageId: number) => updates.push({
      update_id: nextUpdate++,
      callback_query: { id: `cb-${++cbSeq}`, data, from: { id: user }, message: { message_id: messageId, chat: { id: user } } },
    }),
    stop: () => server.stop(true),
  };
}

/** 本地模拟飞书开放平台（HTTP + 长连接 WS，含消息资源下载与文件/图片上传接口） */
function fakeFeishuServer() {
  let wsConn: import("bun").ServerWebSocket<unknown> | null = null;
  const sentMsgs: Array<{ msg_type: string; content: Record<string, any> }> = [];
  const uploadedFiles: Array<{ kind: "file" | "image"; name: string; bytes: Uint8Array }> = [];
  const resources = new Map<string, Uint8Array>();
  let seq = 1n;
  let mid = 3000;

  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req, srv): Promise<Response | undefined> {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        if (srv.upgrade(req, { data: undefined })) return undefined;
        return new Response("upgrade fail", { status: 426 });
      }
      if (url.pathname === "/callback/ws/endpoint") {
        return Response.json({ code: 0, data: { URL: `ws://127.0.0.1:${srv.port}/ws?service_id=9`, ClientConfig: { PingInterval: 60 } } });
      }
      if (url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        return Response.json({ code: 0, tenant_access_token: "t-fake-token", expire: 7200 });
      }
      const resMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(url.pathname);
      if (resMatch) {
        const key = `${decodeURIComponent(resMatch[1]!)}:${decodeURIComponent(resMatch[2]!)}`;
        const data = resources.get(key);
        if (!data) return new Response("not found", { status: 404 });
        return new Response(Buffer.from(data), { status: 200 });
      }
      if (url.pathname === "/open-apis/im/v1/files") {
        const fd = await req.formData();
        const f = fd.get("file") as File;
        const name = String(fd.get("file_name") ?? f?.name ?? "");
        const ab = await f.arrayBuffer();
        uploadedFiles.push({ kind: "file", name, bytes: new Uint8Array(ab) });
        return Response.json({ code: 0, data: { file_key: `fk_${uploadedFiles.length}` } });
      }
      if (url.pathname === "/open-apis/im/v1/images") {
        const fd = await req.formData();
        const f = fd.get("image") as File;
        const ab = await f.arrayBuffer();
        uploadedFiles.push({ kind: "image", name: f.name, bytes: new Uint8Array(ab) });
        return Response.json({ code: 0, data: { image_key: `ik_${uploadedFiles.length}` } });
      }
      if (url.pathname === "/open-apis/im/v1/messages") {
        const body = await req.json() as { msg_type: string; content: string };
        sentMsgs.push({ msg_type: body.msg_type, content: JSON.parse(body.content) as Record<string, any> });
        return Response.json({ code: 0, data: { message_id: `om_${++mid}` } });
      }
      return Response.json({ code: 0, data: {} });
    },
    websocket: {
      open(ws) { wsConn = ws; },
      message() { /* ack/ping */ },
      close(ws) { if (wsConn === ws) wsConn = null; },
    },
  });

  const pushEvent = (eventType: string, event: Record<string, unknown>, typeHeader = "event") => {
    const payload = new TextEncoder().encode(JSON.stringify({ header: { event_id: `ev_${seq}`, event_type: eventType }, event }));
    const frame = encodeFrame({
      seqId: seq++, logId: 1n, service: 9, method: FRAME_DATA,
      headers: [{ key: "type", value: typeHeader }, { key: "message_id", value: `m_${seq}` }, { key: "sum", value: "1" }, { key: "seq", value: "0" }],
      payload,
    });
    wsConn?.send(frame);
  };

  return {
    url: `http://127.0.0.1:${server.port}`,
    sentMsgs,
    uploadedFiles,
    isConnected: () => wsConn !== null,
    registerResource: (messageId: string, fileKey: string, bytes: Uint8Array) => resources.set(`${messageId}:${fileKey}`, bytes),
    pushText: (text: string) => pushEvent("im.message.receive_v1", {
      sender: { sender_type: "user", sender_id: { open_id: FS_OWNER } },
      message: { message_id: `om_in_${seq}`, chat_id: FS_CHAT, message_type: "text", content: JSON.stringify({ text }) },
    }),
    pushPostWithImage: (messageId: string, imageKey: string, caption: string) => pushEvent("im.message.receive_v1", {
      sender: { sender_type: "user", sender_id: { open_id: FS_OWNER } },
      message: {
        message_id: messageId, chat_id: FS_CHAT, message_type: "post",
        content: JSON.stringify({ zh_cn: { content: [[{ tag: "text", text: caption }, { tag: "img", image_key: imageKey }]] } }),
      },
    }),
    pushCardAction: (data: string) => pushEvent("card.action.trigger", {
      operator: { open_id: FS_OWNER },
      context: { open_chat_id: FS_CHAT, open_message_id: "om_card" },
      action: { value: { d: data } },
    }, "card"),
    stop: () => server.stop(true),
  };
}

let tg: ReturnType<typeof fakeTgServer>;
let fsMock: ReturnType<typeof fakeFeishuServer>;
let stack: Stack;
let sessionId: string;
let externalArtifact: string;

beforeAll(async () => {
  tg = fakeTgServer();
  fsMock = fakeFeishuServer();
  stack = await startStack({
    e2e: true,
    extraConfig: {
      channels: {
        telegram: { enabled: true, botToken: TG_TOKEN, apiBase: tg.url, pollTimeoutSec: 1, progressIntervalMs: 500 },
        feishu: { enabled: true, appId: FS_APP, appSecret: FS_SECRET, apiBase: fsMock.url, progressIntervalMs: 500 },
      },
    },
  });
  await waitFor(() => stack.daemon.channels.running().includes("telegram") && fsMock.isConnected(), 10_000);

  // 绑定 Telegram 与 飞书
  const tgCode = createBindCode(stack.home);
  tg.sendText(TG_OWNER, `/bind ${tgCode}`);
  await waitFor(() => tg.textCalls.some((c) => String(c.body.text ?? "").includes("已绑定")), 10_000);

  const fsCode = createBindCode(stack.home);
  fsMock.pushText(`/bind ${fsCode}`);
  await waitFor(() => fsMock.sentMsgs.some((m) => JSON.stringify(m.content).includes("已绑定")), 10_000);

  // 打开一个会话并注入一个外部目录的 .md 产出
  const ack = await stack.phone.request({ type: "session.open", v: 1, reqId: "ch-open", cwd: stack.workDir, continueLast: false }, 30_000);
  expect(ack.type === "ack" && ack.ok).toBe(true);
  sessionId = (ack as { sessionId: string }).sessionId;
  await stack.phone.waitFor((m) => m.type === "session.upsert" && m.session.sessionId === sessionId && m.session.state.phase === "idle", 30_000);

  const extDir = join(dirname(stack.workDir), "external-deliverables");
  mkdirSync(extDir, { recursive: true });
  externalArtifact = join(extDir, "analysis.md");
  writeFileSync(externalArtifact, "# 跨目录分析成果\n结论：一切正常。");
  stack.daemon.files.ingestArtifacts(sessionId, [{
    path: externalArtifact, name: "analysis.md", dir: extDir, dirLabel: "external-deliverables",
    ext: ".md", size: readFileSync(externalArtifact).byteLength, mtime: Date.now(),
    action: "created", scope: "external", exists: true, sessionId,
  }], true);
}, 40_000);

afterAll(async () => {
  await stack?.stop();
  tg?.stop();
  fsMock?.stop();
});

test("R12 Telegram 双向文件：发图/文档直达 PC 会话 + /files 按钮拉取外部产物", async () => {
  // 1. 手机在 Telegram 发一张图（不带附言）→ 落盘 state/uploads 并附默认提示送入会话
  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  tg.registerRemoteFile("fid-photo-1", "photos/shot.jpg", fakePng);
  tg.sendPhoto(TG_OWNER, "fid-photo-1", fakePng.byteLength);

  await waitFor(() => tg.textCalls.some((c) => String(c.body.text ?? "").includes("已保存到 uploads 并交给")), 10_000);
  // 确认 fake-claude 会话收到了包含真实 uploads 路径和默认分析提示的用户块
  const userBlock = await stack.phone.waitFor(
    (m) => m.type === "blocks" && m.blocks.some((b) => b.kind === "user" && b.text.includes(uploadsDir(stack.home)) && b.text.includes(DEFAULT_UPLOAD_INSTRUCTION)),
    15_000,
  );
  expect(userBlock.type).toBe("blocks");

  // 2. 发 /files 查看产出并点按钮拉取外部 .md
  tg.sendText(TG_OWNER, "/files");
  let filesCall: { method: string; body: Record<string, any> } | undefined;
  await waitFor(() => {
    filesCall = tg.textCalls.find((c) => c.method === "sendMessage" && String(c.body.text ?? "").includes("analysis.md"));
    return !!filesCall;
  }, 10_000);
  const btns = ((filesCall!.body.reply_markup?.inline_keyboard ?? []) as { text: string; callback_data: string }[][]).flat();
  const pullBtn = btns.find((b) => b.text.includes("analysis.md"));
  expect(pullBtn).toBeDefined();

  tg.press(TG_OWNER, pullBtn!.callback_data, 2001);
  await waitFor(() => tg.fileUploads.some((u) => u.fileName === "analysis.md"), 10_000);
  const sent = tg.fileUploads.find((u) => u.fileName === "analysis.md")!;
  expect(sent.method).toBe("sendDocument");
  expect(new TextDecoder().decode(sent.bytes)).toContain("跨目录分析成果");
}, 25_000);

test("R12 飞书双向文件：post 图文混发落盘注入会话 + /files 按钮上传文件到聊天", async () => {
  // 1. 飞书发送 post（图文混发）
  const imgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
  fsMock.registerResource("om_post_1", "img_v3_abcd1234", imgBytes);
  fsMock.pushPostWithImage("om_post_1", "img_v3_abcd1234", "请帮我检查这张飞书截图");

  await waitFor(() => fsMock.sentMsgs.some((m) => JSON.stringify(m.content).includes("已保存到 uploads 并交给")), 10_000);
  const userBlock = await stack.phone.waitFor(
    (m) => m.type === "blocks" && m.blocks.some((b) => b.kind === "user" && b.text.includes("请帮我检查这张飞书截图") && b.text.includes(uploadsDir(stack.home))),
    15_000,
  );
  expect(userBlock.type).toBe("blocks");

  // 2. 飞书发 /files 并点击卡片按钮拉取外部 .md
  fsMock.pushText("/files");
  let cardMsg: { msg_type: string; content: Record<string, any> } | undefined;
  await waitFor(() => {
    cardMsg = fsMock.sentMsgs.find((m) => m.msg_type === "interactive" && JSON.stringify(m.content).includes("analysis.md"));
    return !!cardMsg;
  }, 10_000);
  const rawEls = ((cardMsg!.content.body?.elements ?? cardMsg!.content.elements ?? []) as Array<Record<string, any>>);
  const allBtns = rawEls.flatMap((e) => {
    if (e.tag === "button") return [{ text: e.text, value: e.behaviors?.[0]?.value ?? e.value }];
    if (e.tag === "action") return (e.actions ?? []);
    return [];
  }) as Array<{ value?: { d?: string }; text?: { content?: string } }>;
  const btn = allBtns.find((a) => a.text?.content?.includes("analysis.md"));
  expect(btn?.value?.d).toBeTruthy();

  fsMock.pushCardAction(btn!.value!.d!);
  await waitFor(() => fsMock.uploadedFiles.some((u) => u.name === "analysis.md"), 10_000);
  const up = fsMock.uploadedFiles.find((u) => u.name === "analysis.md")!;
  expect(up.kind).toBe("file");
  expect(new TextDecoder().decode(up.bytes)).toContain("跨目录分析成果");
  expect(fsMock.sentMsgs.some((m) => m.msg_type === "file" && typeof m.content.file_key === "string")).toBe(true);
  // 校验文件已真实写入磁盘
  expect(existsSync(uploadsDir(stack.home))).toBe(true);
}, 25_000);
