/** P19 测试用：在临时目录里搭一个模拟产品（结构同 BLUEPRINT P19 公共约定，Key 是假值） */
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FAKE_KEY = "FAKEKEY-test-0123456789abcdef";
export const FAKE_URL = "https://newapi.example.test";
export const FIXTURE_TEMPLATE = join(import.meta.dir, "fixtures", "product", "claudecode.tpl.json");

export interface ProductFixture { root: string; home: string; cfgPath: string; iniPath: string; templatePath: string; productPath: string }

export function writeCfg(path: string, opts: { url?: string; key?: string; model?: string; crlf?: boolean; bom?: boolean } = {}): void {
  const lines = [`url = ${opts.url ?? FAKE_URL}`, `key = ${opts.key ?? FAKE_KEY}`, `model = ${opts.model ?? "yy-claude"}`];
  const eol = opts.crlf ? "\r\n" : "\n";
  writeFileSync(path, (opts.bom ? "﻿" : "") + lines.join(eol) + eol, "utf8");
}

/** iniLines 为 null 时不创建 ini（测试"缺文件时按原版种子生成"） */
export function makeProduct(base: string, opts: {
  key?: string; model?: string; iniLines?: string[] | null; config?: Record<string, unknown>;
  product?: Record<string, unknown>; withProfile?: boolean;
} = {}): ProductFixture {
  const root = join(base, "product");
  const home = join(root, "data");
  mkdirSync(join(root, "profiles"), { recursive: true });
  mkdirSync(join(root, "templates"), { recursive: true });
  mkdirSync(home, { recursive: true });
  const product = {
    schema: 1, id: "yy-test", name: "yy-agent-launcher", exeName: "yy-test.exe", windowTitle: "yy-claude",
    hubUrl: "wss://hub.example.test/agent",
    ...(opts.withProfile === false ? {} : { profile: { dir: "profiles", template: "templates/claudecode.tpl.json", defaultModel: "yy-claude", clearProxyEnv: true, keyLabel: "New-API 的 Key" } }),
    workDirs: { ini: "launcher.config.ini", defaultEntryLabel: "Agent 默认（不指定路径）" },
    launcher: { closeAfterOpen: true },
    ...(opts.product ?? {}),
  };
  const productPath = join(root, "product.json");
  writeFileSync(productPath, JSON.stringify(product, null, 2), "utf8");
  const cfgPath = join(root, "profiles", "yy-claude.cfg");
  writeCfg(cfgPath, { ...(opts.key !== undefined ? { key: opts.key } : {}), ...(opts.model !== undefined ? { model: opts.model } : {}) });
  const templatePath = join(root, "templates", "claudecode.tpl.json");
  copyFileSync(FIXTURE_TEMPLATE, templatePath);
  const iniPath = join(root, "launcher.config.ini");
  if (opts.iniLines !== null) {
    const lines = opts.iniLines ?? ["# test ini", "", "[work_dirs]", "", "[state]", "last_work_dir = "];
    writeFileSync(iniPath, lines.map((l) => l + "\r\n").join(""), "utf8");
  }
  if (opts.config) writeFileSync(join(home, "config.json"), JSON.stringify(opts.config), "utf8");
  return { root, home, cfgPath, iniPath, templatePath, productPath };
}
