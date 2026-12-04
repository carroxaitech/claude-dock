// P0-S3 Bun 能力自检：伪终端（ConPTY）降级链判定、编译、加密、HTTP/WS、控制台能力。
// 用法（在 SRC 下）：bun tools/probes/bun-capability.ts
// 退出码：0 表示第 1-5、7 项全部 PASS（第 6 项只记录事实）；非 0 表示有 FAIL。
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";

const scriptDir = dirname(new URL(import.meta.url).pathname.replace(/^\//, "").replace(/\//g, "\\"));
const root = join(scriptDir, "..", "..", "..");
const capDir = join(root, "tmp", "cap");
mkdirSync(capDir, { recursive: true });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, timeoutMs: number, stepMs = 100): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await sleep(stepMs);
  }
  return fn();
}

type Result = { item: string; status: "PASS" | "FAIL" | "FACT"; detail: string };
const results: Result[] = [];
function record(item: string, status: Result["status"], detail: string) {
  results.push({ item, status, detail });
  console.log(`[${status}] ${item}: ${detail}`);
}

function spawnPty(cmd: string[], cols: number, rows: number) {
  let out = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn(cmd, {
    terminal: {
      cols,
      rows,
      data(_term: unknown, chunk: Uint8Array) {
        out += decoder.decode(chunk, { stream: true });
      },
    },
  });
  return { proc, term: (proc as unknown as { terminal: { write(d: string): void; resize(c: number, r: number): void; close(): void } }).terminal, getOut: () => out };
}

async function compile(srcFile: string, outFile: string): Promise<boolean> {
  const proc = Bun.spawn([process.execPath, "build", "--compile", srcFile, "--outfile", outFile], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  if (code !== 0) {
    const err = await new Response(proc.stderr as unknown as ReadableStream).text().catch(() => "");
    console.log(`compile failed (${srcFile}): ${err.slice(0, 500)}`);
  }
  return code === 0 && existsSync(outFile);
}

// 第 1 项：伪终端 echo
async function check1(): Promise<boolean> {
  const { proc, getOut } = spawnPty(["cmd.exe", "/c", "echo cd-pty-ok"], 80, 24);
  const code = await proc.exited;
  const ok = code === 0 && getOut().includes("cd-pty-ok");
  record("1-pty-echo", ok ? "PASS" : "FAIL", `exit=${code} contains=${getOut().includes("cd-pty-ok")}`);
  return ok;
}

// 第 2 项：交互式 cmd + resize
async function check2(): Promise<boolean> {
  const { proc, term, getOut } = spawnPty(["cmd.exe"], 80, 24);
  try {
    await sleep(700);
    term.write("echo hello\r");
    const got = await waitFor(() => getOut().includes("hello"), 3000);
    let resizeOk = true;
    try { term.resize(50, 20); } catch { resizeOk = false; }
    term.write("exit\r");
    const code = await Promise.race([proc.exited, sleep(5000).then(() => -1)]);
    const ok = got && resizeOk && code === 0;
    record("2-pty-interactive", ok ? "PASS" : "FAIL", `hello=${got} resizeOk=${resizeOk} exit=${code}`);
    return ok;
  } finally {
    try { term.close(); } catch { /* ignore */ }
  }
}

// 第 3 项：编译后的 exe 同样能用伪终端
async function check3(): Promise<boolean> {
  const childSrc = join(capDir, "cap-child.ts");
  writeFileSync(childSrc, [
    'let out = "";',
    'const dec = new TextDecoder();',
    'const proc = Bun.spawn(["cmd.exe", "/c", "echo cd-pty-ok"], {',
    "  terminal: { cols: 80, rows: 24, data(_t: unknown, chunk: Uint8Array) { out += dec.decode(chunk); } },",
    "});",
    "const code = await proc.exited;",
    'console.log(code === 0 && out.includes("cd-pty-ok") ? "CAP_COMPILED_OK" : "CAP_COMPILED_FAIL");',
    "",
  ].join("\n"), "utf8");
  const exe = join(capDir, "cap.exe");
  if (!(await compile(childSrc, exe))) {
    record("3-compiled-pty", "FAIL", "compile failed");
    return false;
  }
  const proc = Bun.spawn([exe], { stdout: "pipe", stderr: "pipe" });
  const text = await new Response(proc.stdout as unknown as ReadableStream).text();
  const code = await proc.exited;
  const ok = code === 0 && text.includes("CAP_COMPILED_OK");
  record("3-compiled-pty", ok ? "PASS" : "FAIL", `exit=${code} out=${text.trim().slice(0, 120)}`);
  return ok;
}

// 第 4 项：AES-GCM
async function check4(): Promise<boolean> {
  try {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode("cd-aes-ok");
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode("pc-test") }, key, plain);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode("pc-test") }, key, ct);
    const ok = new TextDecoder().decode(pt) === "cd-aes-ok";
    record("4-aes-gcm", ok ? "PASS" : "FAIL", "roundtrip");
    return ok;
  } catch (e) {
    record("4-aes-gcm", "FAIL", String(e).slice(0, 200));
    return false;
  }
}

// 第 5 项：Bun.serve HTTP + WebSocket
async function check5(): Promise<boolean> {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (new URL(req.url).pathname === "/ws") {
        if (srv.upgrade(req)) return undefined;
        return new Response("upgrade failed", { status: 400 });
      }
      return new Response("cd-http-ok", { status: 200 });
    },
    websocket: {
      message(ws, message) { ws.send(typeof message === "string" ? message : "bin"); },
    },
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const httpOk = (await (await fetch(base + "/")).text()) === "cd-http-ok";
    const wsOk = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 4000);
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
      ws.onopen = () => ws.send("cd-ws-ok");
      ws.onmessage = (ev) => { clearTimeout(timer); ws.close(); resolve(ev.data === "cd-ws-ok"); };
      ws.onerror = () => { clearTimeout(timer); resolve(false); };
    });
    const ok = httpOk && wsOk;
    record("5-serve-http-ws", ok ? "PASS" : "FAIL", `http=${httpOk} ws=${wsOk} port=${server.port}`);
    return ok;
  } catch (e) {
    record("5-serve-http-ws", "FAIL", String(e).slice(0, 200));
    return false;
  } finally {
    server.stop(true);
  }
}

// 第 6 项：控制台关闭事件（只记录事实）
async function check6(): Promise<void> {
  const marker = join(capDir, "close-marker.txt");
  const pidFile = join(capDir, "close-pid.txt");
  try { rmSync(marker, { force: true }); rmSync(pidFile, { force: true }); } catch { /* ignore */ }
  const src = join(capDir, "close-probe.ts");
  const capDirEsc = capDir.replace(/\\/g, "\\\\");
  writeFileSync(src, [
    'import { writeFileSync, appendFileSync } from "node:fs";',
    `const marker = "${capDirEsc}\\\\close-marker.txt";`,
    `const pidFile = "${capDirEsc}\\\\close-pid.txt";`,
    'function note(s: string) { try { appendFileSync(marker, s + "\\n", "utf8"); } catch {} }',
    'writeFileSync(pidFile, String(process.pid), "utf8");',
    'for (const sig of ["SIGHUP", "SIGINT", "SIGBREAK", "SIGTERM"] as const) {',
    "  try { process.on(sig as never, () => { note(sig); process.exit(0); }); } catch {}",
    "}",
    'process.on("exit", () => note("exit"));',
    'console.log("close-probe ready pid=" + process.pid);',
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n"), "utf8");
  const exe = join(capDir, "close-probe.exe");
  if (!(await compile(src, exe))) {
    record("6-console-close", "FACT", "compile failed, skipped");
    return;
  }
  // 新控制台窗口启动（自有测试进程，随后自己关闭）。用 Start-Process 避免 cmd start 的参数转义挂起，并加超时兜底。
  const starter = Bun.spawn(["powershell", "-NoProfile", "-Command", `Start-Process -FilePath '${exe}'`], { stdout: "ignore", stderr: "ignore" });
  await Promise.race([starter.exited, sleep(8000)]);
  const hasPid = await waitFor(() => existsSync(pidFile), 8000);
  if (!hasPid) {
    record("6-console-close", "FACT", "close-probe did not start (no pid file)");
    return;
  }
  const pid = readFileSync(pidFile, "utf8").trim();
  const ps = Bun.spawn(["powershell", "-NoProfile", "-Command", `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).CloseMainWindow() | Out-Null`], { stdout: "ignore", stderr: "ignore" });
  await ps.exited;
  await sleep(3000);
  let content = "";
  try { content = existsSync(marker) ? readFileSync(marker, "utf8").trim() : ""; } catch { /* ignore */ }
  // 兜底清理自有测试进程
  const killer = Bun.spawn(["taskkill", "/PID", pid, "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
  await killer.exited;
  record("6-console-close", "FACT", `pid=${pid} marker=${JSON.stringify(content || "(none)")} (P6-S4 看门狗兜底，不判定通过与否)`);
}

// 第 7 项：控制台能力（raw mode / resize 事件 / VT 输出）
async function check7(): Promise<boolean> {
  const src = join(capDir, "console-probe.ts");
  writeFileSync(src, [
    'process.stdout.write("\\x1b[31mX\\x1b[0m");',
    "const s: any = process.stdin as any;",
    'if (typeof s.setRawMode === "function") { s.setRawMode(true); process.stdout.write("RAWMODE_OK"); } else { process.stdout.write("RAWMODE_MISSING"); }',
    'process.stdin.on("data", (c: Buffer) => { process.stdout.write("HEX:" + Buffer.from(c).toString("hex")); });',
    '(process.stdout as any).on("resize", () => { process.stdout.write(`SIZE:${process.stdout.columns}x${process.stdout.rows}`); });',
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n"), "utf8");
  const exe = join(capDir, "console-probe.exe");
  if (!(await compile(src, exe))) {
    record("7-console-capability", "FAIL", "compile failed");
    return false;
  }
  const { proc, term, getOut } = spawnPty([exe], 80, 24);
  try {
    await waitFor(() => getOut().includes("RAWMODE_OK") || getOut().includes("RAWMODE_MISSING"), 5000);
    const rawOk = getOut().includes("RAWMODE_OK");
    term.write("\x1b[A");
    const upOk = await waitFor(() => getOut().includes("1b5b41"), 3000);
    term.write("\x03");
    const ctrlOk = await waitFor(() => getOut().includes("HEX:03"), 3000);
    term.resize(60, 20);
    const resizeOk = await waitFor(() => getOut().includes("60x20"), 3000);
    // ConPTY 会把 \x1b[0m 归一化为 \x1b[m（实测），两者都算 VT 透传成功
    const vtOk = getOut().includes("\x1b[31mX\x1b[0m") || getOut().includes("\x1b[31mX\x1b[m") || getOut().includes("\x1b[31mX");
    const ok = rawOk && upOk && ctrlOk && resizeOk && vtOk;
    record("7-console-capability", ok ? "PASS" : "FAIL", `raw=${rawOk} upHex=${upOk} ctrlC=${ctrlOk} resizeEvent=${resizeOk} vt=${vtOk}`);
    return ok;
  } finally {
    try { (proc as unknown as { kill(): void }).kill(); } catch { /* ignore */ }
    try { term.close(); } catch { /* ignore */ }
  }
}

const oks: boolean[] = [];
oks.push(await check1());
oks.push(await check2());
oks.push(await check3());
oks.push(await check4());
oks.push(await check5());
await check6();
oks.push(await check7());
const allPass = oks.every(Boolean);
console.log(`SUMMARY: ${results.map((r) => `${r.item}=${r.status}`).join(" ")}`);
console.log(allPass ? "RESULT: PASS" : "RESULT: FAIL");
process.exit(allPass ? 0 : 1);
