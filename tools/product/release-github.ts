/**
 * 构建产品仓库公开 GitHub Release 资产与 latest.json（纯脱敏，仅含 .example 模板，零个人密钥/令牌/域名）。
 * 产物：
 * - <assetPrefix>-config-v<ver>.zip：轻量产品配件更新包（templates/product.json/start.bat/docs/*.example），供独立更新产品层；
 * - <assetPrefix>-v<ver>-win-x64.zip：完整标准包（产品配件 + 核心引擎）；
 * - <assetPrefix>-v<ver>-win-x64-wt.zip：完整便携终端包（同上 + Windows Terminal Preview 便携版）；
 * - latest.json：产品 Release 清单与 SHA-256。
 *
 * 用法：bun tools/product/release-github.ts <产品 src 目录> --repo <owner/repo> [--prefix yy-claude] [--out <dir>] [--core-zip <path>]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { unzipSync, zipSync } from "fflate";
import { APP_VERSION } from "../../packages/agent/src/main-shared";
import { parseProduct, PRODUCT_FILE } from "../../packages/agent/src/product";
import { fetchConpty } from "../package/fetch-conpty";
import { fetchTerminal } from "../package/fetch-terminal";
import { compileAgent, noticeText, ROOT, sha256 } from "../package/shared";
import { CORE_DIR, CORE_VERSION_FILE, coreVersionText, TERMINAL_DIR } from "./lib";

function argVal(name: string, fallback = ""): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const EXCLUDE_TOP = new Set([".git", "core", "temp", "release", "history", "node_modules"]);

function walkPublicProductFiles(root: string, base = root): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {};
  for (const e of readdirSync(base, { withFileTypes: true })) {
    const abs = join(base, e.name);
    const rel = relative(root, abs).replace(/\\/g, "/");
    const top = rel.split("/")[0]!.toLowerCase();
    if (EXCLUDE_TOP.has(top)) continue;
    if (e.isDirectory()) {
      Object.assign(out, walkPublicProductFiles(root, abs));
      continue;
    }
    if (!e.isFile()) continue;
    const low = rel.toLowerCase();
    // 严格只打模板与公开文件，绝不打包真实运行期配置文件
    if (low === "launcher.config.ini" || low === "data/config.json") continue;
    if (low.startsWith("data/state/")) continue;
    if (low.startsWith("profiles/") && low.endsWith(".cfg")) continue;
    if (low === ".gitignore") continue;
    out[rel] = new Uint8Array(readFileSync(abs));
  }
  return out;
}

async function main(): Promise<void> {
  const productSrc = process.argv[2];
  if (!productSrc || productSrc.startsWith("--")) {
    console.error("Usage: bun tools/product/release-github.ts <产品 src 目录> --repo <owner/repo> [--prefix <name>] [--out <dir>] [--core-zip <zip>]");
    process.exit(2);
  }
  const srcRoot = resolve(productSrc);
  const p = parseProduct(JSON.parse(readFileSync(join(srcRoot, PRODUCT_FILE), "utf8").replace(/^\uFEFF/, "")));
  const version = p.version?.trim() || APP_VERSION;
  const tag = `v${version}`;
  const repo = argVal("--repo", p.update?.productRepo || "");
  if (!repo) { console.error("缺少 --repo 或 product.json 中的 update.productRepo"); process.exit(2); }
  const prefix = argVal("--prefix", repo.split("/")[1] || p.id);
  const notes = argVal("--notes", `${p.name} ${tag}`);
  const outDir = resolve(argVal("--out", join(ROOT, "tmp", `gh-release-product-${prefix}-${version}`)));
  const coreZipArg = argVal("--core-zip", "");

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  // 1. 收集公开产品配置层文件（含 *.example 模板、templates/、product.json、start.bat、docs/、README.md）
  const configFiles = walkPublicProductFiles(srcRoot);
  const configName = `${prefix}-config-${tag}.zip`;
  const configZipBytes = zipSync(configFiles, { level: 6 });
  writeFileSync(join(outDir, configName), configZipBytes);

  // 2. 准备核心引擎二进制（复用 --core-zip 或现编）
  const coreFiles: Record<string, Uint8Array> = {};
  if (coreZipArg && existsSync(coreZipArg)) {
    const entries = unzipSync(new Uint8Array(readFileSync(coreZipArg)));
    const exeBytes = entries["claudedock.exe"] ?? entries[p.exeName];
    if (!exeBytes) throw new Error(`core zip 缺少可执行文件: ${coreZipArg}`);
    coreFiles[p.exeName] = exeBytes;
    if (entries["conpty.dll"]) coreFiles["conpty.dll"] = entries["conpty.dll"];
    if (entries["OpenConsole.exe"]) coreFiles["OpenConsole.exe"] = entries["OpenConsole.exe"];
    coreFiles["THIRD_PARTY_NOTICES.txt"] = entries["THIRD_PARTY_NOTICES.txt"] ?? new TextEncoder().encode(noticeText(false));
  } else {
    const stage = join(ROOT, "tmp", `gh-stage-product-${prefix}`);
    mkdirSync(stage, { recursive: true });
    const exePath = join(stage, p.exeName);
    compileAgent(exePath);
    const conptyDir = await fetchConpty();
    coreFiles[p.exeName] = new Uint8Array(readFileSync(exePath));
    coreFiles["conpty.dll"] = new Uint8Array(readFileSync(join(conptyDir, "conpty.dll")));
    coreFiles["OpenConsole.exe"] = new Uint8Array(readFileSync(join(conptyDir, "OpenConsole.exe")));
    coreFiles["THIRD_PARTY_NOTICES.txt"] = new TextEncoder().encode(noticeText(false));
    rmSync(stage, { recursive: true, force: true });
  }
  const coreHashEntries = Object.entries(coreFiles).map(([name, bytes]) => ({ name, sha256: sha256(bytes) }));
  coreFiles[CORE_VERSION_FILE] = new TextEncoder().encode(coreVersionText(p, coreHashEntries));

  // 3. 组装完整标准包与 -wt 便携终端包
  const stdFiles: Record<string, Uint8Array> = { ...configFiles };
  for (const [name, bytes] of Object.entries(coreFiles)) stdFiles[`${CORE_DIR}/${name}`] = bytes;
  const stdName = `${prefix}-${tag}-win-x64.zip`;
  const stdZipBytes = zipSync(stdFiles, { level: 6 });
  writeFileSync(join(outDir, stdName), stdZipBytes);

  const term = await fetchTerminal();
  const wtFiles: Record<string, Uint8Array> = {
    ...stdFiles,
    [`${CORE_DIR}/THIRD_PARTY_NOTICES.txt`]: new TextEncoder().encode(noticeText(true)),
  };
  for (const rel of Object.keys(term.files)) {
    wtFiles[`${CORE_DIR}/${TERMINAL_DIR}/${rel}`] = new Uint8Array(readFileSync(join(term.dir, rel)));
  }
  wtFiles[`${CORE_DIR}/${TERMINAL_DIR}/.portable`] = new Uint8Array();
  const wtName = `${prefix}-${tag}-win-x64-wt.zip`;
  const wtZipBytes = zipSync(wtFiles, { level: 6 });
  writeFileSync(join(outDir, wtName), wtZipBytes);

  const dlUrl = (name: string) => `https://github.com/${repo}/releases/download/${tag}/${name}`;
  const required = process.argv.includes("--required");
  const minVersion = argVal("--min-version", "").trim();
  const manifest = {
    schema: 1,
    kind: "product",
    productId: p.id,
    version,
    tag,
    publishedAt: new Date().toISOString(),
    notes,
    ...(required ? { required: true } : {}),
    ...(minVersion ? { minVersion } : {}),
    coreRepo: p.update?.coreRepo || "carroxaitech/claude-dock",
    assets: {
      config: { name: configName, url: dlUrl(configName), size: configZipBytes.byteLength, sha256: sha256(configZipBytes) },
      standard: { name: stdName, url: dlUrl(stdName), size: stdZipBytes.byteLength, sha256: sha256(stdZipBytes) },
      wt: { name: wtName, url: dlUrl(wtName), size: wtZipBytes.byteLength, sha256: sha256(wtZipBytes) },
    },
  };
  writeFileSync(join(outDir, "latest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  console.log(`Built public GitHub Release for ${repo} ${tag} -> ${outDir}`);
  for (const [k, v] of Object.entries(manifest.assets)) {
    console.log(`  [${k}] ${v.name}  ${v.size} bytes  sha256 ${v.sha256}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
