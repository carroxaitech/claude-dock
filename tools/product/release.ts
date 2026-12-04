/**
 * P19-S6：生成产品分发包（不带终端 / -wt 带 Windows Terminal Preview 便携版）
 * bun tools/product/release.ts <产品根目录> [--no-wt]
 * 需要先执行 product:sync；设备令牌从部署令牌文件读取，只写进包内的 data\config.json，不打印。
 */
import { resolve } from "node:path";
import { readDeployToken } from "../package/shared";
import { releaseProduct } from "./lib";

const args = process.argv.slice(2);
const root = args.find((a) => !a.startsWith("--"));
if (!root) { console.error("Usage: bun tools/product/release.ts <产品根目录> [--no-wt]"); process.exit(2); }
const tok = readDeployToken();
if (!tok) { console.error("没有找到部署令牌文件（tmp/deploy-hub.env），分发包里的手机功能将不可用；已停止"); process.exit(1); }
await releaseProduct({ root: resolve(root), token: tok.token, ...(args.includes("--no-wt") ? { terminal: null } : {}) });
