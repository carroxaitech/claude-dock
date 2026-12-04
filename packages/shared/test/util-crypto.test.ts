import { test, expect } from "bun:test";
import {
  b64uDecode, b64uEncode, decrypt, encrypt, E2eError, generateE2eKey, sha256Hex, tailLines, truncateBytes,
} from "../src/index";

test("sha256Hex 已知向量", async () => {
  expect(await sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
test("b64u 往返且无填充", () => {
  const key = generateE2eKey();
  expect(key).not.toContain("=");
  expect(b64uDecode(key).length).toBe(32);
  expect(new TextDecoder().decode(b64uDecode(b64uEncode("中文😀")))).toBe("中文😀");
  expect(() => b64uDecode("a*b")).toThrow();
});
test("truncateBytes 不切断代理对与多字节", () => {
  const s = truncateBytes("中文😀abc", 7); // 中(3)+文(3)=6，😀需4放不下
  expect(s).toBe("中文");
  expect(truncateBytes("😀😀", 4)).toBe("😀");
  expect(truncateBytes("abc", 10)).toBe("abc");
  expect(truncateBytes("abc", 0)).toBe("");
  // 结果可正常编码往返，无替换字符
  expect(truncateBytes("a😀b", 5)).toBe("a😀");
  expect(truncateBytes("a😀b", 5)).not.toContain("�");
});
test("tailLines", () => {
  expect(tailLines("a\nb\nc\n", 2)).toBe("b\nc");
  expect(tailLines("a\nb", 5)).toBe("a\nb");
  expect(tailLines("a\nb", 0)).toBe("");
});
test("e2e 往返、IV 随机、篡改与错 deviceId 抛 E2eError", async () => {
  const key = generateE2eKey();
  const plain = JSON.stringify({ type: "blocks", text: "机密中文😀" });
  const e1 = await encrypt(key, "pc-1", plain);
  const e2 = await encrypt(key, "pc-1", plain);
  expect(e1).not.toBe(e2);
  expect(JSON.parse(e1).iv).not.toBe(JSON.parse(e2).iv);
  expect(await decrypt(key, "pc-1", e1)).toBe(plain);
  expect(JSON.parse(e1).e).toBe(1);
  // 篡改 ct
  const env = JSON.parse(e1) as { ct: string };
  env.ct = (env.ct[0] === "A" ? "B" : "A") + env.ct.slice(1);
  await expect(decrypt(key, "pc-1", JSON.stringify(env))).rejects.toBeInstanceOf(E2eError);
  await expect(decrypt(key, "pc-2", e1)).rejects.toBeInstanceOf(E2eError);
  await expect(decrypt(generateE2eKey(), "pc-1", e1)).rejects.toBeInstanceOf(E2eError);
  await expect(decrypt(key, "pc-1", "not-json")).rejects.toBeInstanceOf(E2eError);
  await expect(decrypt("short", "pc-1", e1)).rejects.toBeInstanceOf(E2eError);
});
