/**
 * P19-S6：把核心同步进产品目录
 * bun tools/product/sync.ts <产品根目录> [--no-token]
 * 令牌只在需要生成 data\config.json 时读取，不打印。
 */
import { resolve } from "node:path";
import { readDeployToken } from "../package/shared";
import { syncProduct } from "./lib";

const args = process.argv.slice(2);
const root = args.find((a) => !a.startsWith("--"));
if (!root) { console.error("Usage: bun tools/product/sync.ts <产品根目录> [--no-token]"); process.exit(2); }
const tok = args.includes("--no-token") ? null : readDeployToken();
if (!args.includes("--no-token") && !tok) console.warn("警告：没有找到部署令牌文件；新生成的 data\config.json 里 deviceToken 为空，手机功能不可用");
const r = await syncProduct({ root: resolve(root), token: tok?.token ?? null });
for (const f of r.files) console.log(`  ${f.sha256}  ${f.name}`);
