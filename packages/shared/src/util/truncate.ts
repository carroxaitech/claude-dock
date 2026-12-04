const enc = new TextEncoder();
export function truncateBytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (enc.encode(str).length <= maxBytes) return str;
  let out = "";
  let used = 0;
  for (const ch of str) {
    const n = enc.encode(ch).length;
    if (used + n > maxBytes) break;
    out += ch; used += n;
  }
  return out;
}
export function tailLines(str: string, n: number): string {
  if (n <= 0) return "";
  const lines = str.split("\n");
  // 末尾换行产生的空尾不算一行
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-n).join("\n");
}
