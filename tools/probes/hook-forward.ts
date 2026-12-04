export {};
// SessionStart 的 http hook 被 Claude 跳过（实测），故用 command hook 转发到同一 hook 服务。
const url = process.argv[process.argv.indexOf("--url") + 1] ?? "";
const input = await new Response(Bun.stdin.stream()).text();
try {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: input });
  process.stdout.write(await r.text());
} catch {
  process.stdout.write("{}");
}
