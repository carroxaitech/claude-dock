import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHub, type HubHandle } from "../../../hub/src/hub";
import { startDaemon, type DaemonHandle } from "../../src/daemon/daemon";
import { ensureIdentity } from "../../src/identity";
import { connectPhone, type PhoneClient } from "../../../../tools/acceptance/phone-client";
import { tmpDir, cleanupDir, waitFor } from "../util";
import { makeProduct, type ProductFixture } from "../util-product";

const DEVICE_TOKEN = "test-device-token-1234567890abcd";

function srcRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "..", "..");
}

export interface Stack {
  phone: PhoneClient;
  hubUrl: string;
  home: string;
  workDir: string;
  fakeProjects: string;
  hub: HubHandle;
  daemon: Extract<DaemonHandle, { alreadyRunning: false }>;
  deviceId: string;
  stop: () => Promise<void>;
}

export async function startStack(opts: {
  e2e?: boolean;
  onHubFrame?: (direction: "in" | "out", connKind: "agent" | "browser", data: string) => void;
  /** P19：以模拟产品目录运行（home = <root>\product\data，工作目录写在 ini 中） */
  product?: { key?: string; withProfile?: boolean };
  /** 追加到 config.json 的字段（例如聊天通道配置） */
  extraConfig?: Record<string, unknown>;
} = {}): Promise<Stack & { product?: ProductFixture }> {
  const e2e = opts.e2e ?? true;
  const root = tmpDir("stack");
  const workDir = join(root, "work");
  const fakeProjects = join(root, "fake-projects");
  const webRoot = join(root, "web");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(fakeProjects, { recursive: true });
  mkdirSync(webRoot, { recursive: true });

  const hub = createHub({
    port: 0, host: "127.0.0.1", dataDir: join(root, "hub-data"), webRoot,
    deviceToken: DEVICE_TOKEN, ...(opts.onHubFrame ? { onFrame: opts.onHubFrame } : {}),
  });
  const baseConfig = {
    hubUrl: `ws://127.0.0.1:${hub.port}/agent`,
    deviceToken: DEVICE_TOKEN,
    deviceName: "test-pc",
    launcher: "test-inline",
    e2e,
    ...(opts.extraConfig ?? {}),
  };
  let product: ProductFixture | undefined;
  let home: string;
  if (opts.product) {
    product = makeProduct(root, {
      ...(opts.product.key !== undefined ? { key: opts.product.key } : {}),
      ...(opts.product.withProfile !== undefined ? { withProfile: opts.product.withProfile } : {}),
      iniLines: ["# test ini", "", "[work_dirs]", `1 = ${workDir}`, "", "[state]", `last_work_dir = ${workDir}`],
      config: baseConfig,
    });
    home = product.home;
  } else {
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify({ ...baseConfig, workDirs: [workDir], allowAnyDir: false }), "utf8");
  }

  const fake = join(srcRoot(), "tools", "fake-claude", "fake-claude.ts");
  const prevCmd = process.env.CLAUDEDOCK_CLAUDE_CMD;
  const prevFake = process.env.FAKE_CLAUDE_PROJECTS;
  process.env.CLAUDEDOCK_CLAUDE_CMD = JSON.stringify([process.execPath, fake]);
  process.env.FAKE_CLAUDE_PROJECTS = fakeProjects;

  const daemon = await startDaemon({ home });
  if (daemon.alreadyRunning) {
    hub.stop();
    throw new Error("daemon already running in startStack");
  }
  try {
    await waitFor(() => daemon.hubLink.state === "connected", 10000);
  } catch (e) {
    daemon.stop(); hub.stop();
    throw e;
  }
  const identity = ensureIdentity(home);
  const phone = await connectPhone({
    webBase: hub.url,
    accessToken: identity.accessToken,
    ...(e2e ? { e2eKey: identity.e2eKey } : {}),
    deviceId: identity.deviceId,
  });

  return {
    ...(product ? { product } : {}),
    phone,
    hubUrl: hub.url,
    home,
    workDir,
    fakeProjects,
    hub,
    daemon,
    deviceId: identity.deviceId,
    stop: async () => {
      try { phone.close(); } catch { /* ignore */ }
      try { daemon.stop(); } catch { /* ignore */ }
      try { hub.stop(); } catch { /* ignore */ }
      if (prevCmd === undefined) delete process.env.CLAUDEDOCK_CLAUDE_CMD; else process.env.CLAUDEDOCK_CLAUDE_CMD = prevCmd;
      if (prevFake === undefined) delete process.env.FAKE_CLAUDE_PROJECTS; else process.env.FAKE_CLAUDE_PROJECTS = prevFake;
      await Bun.sleep(300);
      cleanupDir(root);
    },
  };
}
