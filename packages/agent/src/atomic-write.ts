import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

/** 改名被拒时会重试的错误码：Windows 上目标文件被其他进程以不允许删除的方式打开时返回这几种（P19-S1） */
const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
export const ATOMIC_WRITE_MAX_TRIES = 20;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface AtomicWriteStats { retries: number }

/**
 * 先写临时文件再改名覆盖目标文件（P19-S1）。
 * 改名遇到 EPERM / EBUSY / EACCES 时最多尝试 20 次，间隔从 25 ms 起逐次增加、最长 200 ms（总等待约 3 秒）；
 * 仍失败时删除临时文件并抛出原错误。返回本次的重试次数（测试用）。
 */
export function atomicWriteFileSync(file: string, data: string | Uint8Array): AtomicWriteStats {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data);
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(tmp, file);
      return { retries: attempt - 1 };
    } catch (e) {
      const code = (e as { code?: string }).code ?? "";
      if (!RETRY_CODES.has(code) || attempt >= ATOMIC_WRITE_MAX_TRIES) {
        try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw e;
      }
      sleepSync(Math.min(25 * attempt, 200));
    }
  }
}
