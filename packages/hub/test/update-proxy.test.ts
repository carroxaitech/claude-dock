import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHub, type HubHandle } from "../src/hub";

const TOKEN = "hub-test-device-token-1234567890abcdef";
const dirs: string[] = [];
const hubs: HubHandle[] = [];

afterEach(() => {
  while (hubs.length) hubs.pop()!.stop();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function startTestHub(opts: { allowRepos?: string; allowPublic?: boolean; fetchFn: typeof fetch }) {
  const dir = mkdtempSync(join(tmpdir(), "cd-hub-upd-"));
  dirs.push(dir);
  const h = createHub({
    port: 0,
    host: "127.0.0.1",
    dataDir: dir,
    webRoot: dir,
    deviceToken: TOKEN,
    updateAllowRepos: opts.allowRepos,
    updatePublic: opts.allowPublic,
    updateFetchFn: opts.fetchFn,
  });
  hubs.push(h);
  return h;
}

describe("Hub /updates/ 白名单鉴权更新中转（方案 B）", () => {
  test("未带令牌或错误令牌返回 401，非白名单仓库返回 403，非法路径返回 400", async () => {
    let upstreamHits = 0;
    const h = startTestHub({
      fetchFn: (async () => { upstreamHits++; return Response.json({ ok: true }); }) as unknown as typeof fetch,
    });

    const r1 = await fetch(`${h.url}/updates/carroxaitech/claude-dock/latest.json`);
    expect(r1.status).toBe(401);

    const r2 = await fetch(`${h.url}/updates/carroxaitech/claude-dock/latest.json`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(r2.status).toBe(401);

    const r3 = await fetch(`${h.url}/updates/evil/other-repo/latest.json`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(r3.status).toBe(403);

    const r4 = await fetch(`${h.url}/updates/carroxaitech/claude-dock/download/v1.3.3/..bad..zip`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(r4.status).toBe(400);
    expect(upstreamHits).toBe(0);
  });

  test("携带正确 DEVICE_TOKEN 拉取 latest.json（带 60s 缓存）与流式下载 Release zip", async () => {
    const called: string[] = [];
    const fakeZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
    const h = startTestHub({
      fetchFn: (async (url: string | URL | Request) => {
        const u = String(url);
        called.push(u);
        if (u.endsWith("/releases/latest/download/latest.json")) {
          return new Response(JSON.stringify({ schema: 1, kind: "core", version: "1.3.3", assets: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (u.endsWith("/releases/download/v1.3.3/claudedock-core-v1.3.3-win-x64.zip")) {
          return new Response(fakeZip, {
            status: 200,
            headers: { "content-type": "application/zip", "content-length": String(fakeZip.byteLength) },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    const m1 = await fetch(`${h.url}/updates/carroxaitech/claude-dock/latest.json`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(m1.status).toBe(200);
    expect(m1.headers.get("x-update-cache")).toBe("MISS");
    expect((await m1.json() as { version: string }).version).toBe("1.3.3");

    // 60 秒内第二次命中内存缓存，不再请求 GitHub
    const m2 = await fetch(`${h.url}/updates/carroxaitech/claude-dock/latest.json`, {
      headers: { "x-device-token": TOKEN },
    });
    expect(m2.status).toBe(200);
    expect(m2.headers.get("x-update-cache")).toBe("HIT");
    expect(called.length).toBe(1);

    // 流式下载二进制包
    const z = await fetch(`${h.url}/updates/carroxaitech/claude-dock/download/v1.3.3/claudedock-core-v1.3.3-win-x64.zip`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(z.status).toBe(200);
    expect(new Uint8Array(await z.arrayBuffer())).toEqual(fakeZip);
    expect(called.length).toBe(2);
  });

  test("支持自定义 UPDATE_ALLOW_REPOS 与关闭中转（none）", async () => {
    const hCustom = startTestHub({
      allowRepos: "myorg/my-product",
      allowPublic: true,
      fetchFn: (async () => new Response(JSON.stringify({ schema: 1, kind: "product", version: "2.0.0", assets: {} }))) as unknown as typeof fetch,
    });
    const ok = await fetch(`${hCustom.url}/updates/myorg/my-product/latest.json`);
    expect(ok.status).toBe(200);
    const denied = await fetch(`${hCustom.url}/updates/carroxaitech/claude-dock/latest.json`);
    expect(denied.status).toBe(403);

    const hOff = startTestHub({
      allowRepos: "none",
      fetchFn: (async () => new Response("no")) as unknown as typeof fetch,
    });
    const offRes = await fetch(`${hOff.url}/updates/carroxaitech/claude-dock/latest.json`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(offRes.status).toBe(404);
  });
});
