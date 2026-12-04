import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isCompiled } from "./paths";

/** 返回启动自身的命令数组：编译后 [execPath]，未编译 [execPath, main.ts 绝对路径] */
export function selfCommand(): string[] {
  if (isCompiled()) return [process.execPath];
  const here = dirname(fileURLToPath(import.meta.url));
  return [process.execPath, resolve(join(here, "main.ts"))];
}
export { isCompiled };
