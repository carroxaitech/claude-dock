/**
 * P19-S6：检查产品分发包
 * bun tools/product/verify.ts <产品根目录> [zip ...] [--no-run]
 * 不指定 zip 时检查 <产品>\release\ 下当前核心版本的全部 zip。
 */
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { APP_VERSION } from "../../packages/agent/src/main-shared";
import { readDeployToken } from "../package/shared";
import { loadProductAt, verifyProductZip } from "./lib";

const args = process.argv.slice(2);
const pos = args.filter((a) => !a.startsWith("--"));
if (!pos[0]) { console.error("Usage: bun tools/product/verify.ts <产品根目录> [zip ...] [--no-run]"); process.exit(2); }
const root = resolve(pos[0]);
const p = loadProductAt(root);
const zips = pos.length > 1 ? pos.slice(1).map((z) => resolve(z)) : readdirSync(join(root, "release")).filter((n) => n.startsWith(`${p.id}-${APP_VERSION}-`) && n.endsWith(".zip")).map((n) => join(root, "release", n));
if (zips.length === 0) { console.error("没有找到分发包"); process.exit(1); }
let fails = 0;
for (const z of zips) {
  console.log(`== ${z}`);
  const r = verifyProductZip({ zip: z, root, token: readDeployToken()?.token ?? null, runExe: !args.includes("--no-run") });
  r.lines.forEach((l) => console.log(l));
  fails += r.fails;
}
console.log(fails === 0 ? "ALL PASS" : `${fails} FAIL`);
process.exit(fails === 0 ? 0 : 1);
