import { afterEach, expect, test } from "bun:test";
import { loginEnvironment, parseEnvBlock, sessionBaseEnv, setLoginEnvProvider } from "../src/session/login-env";
import { buildClaudeEnv } from "../src/session/host";

afterEach(() => setLoginEnvProvider(null));

test("P18-S7：环境块解析跳过驱动器当前目录项", () => {
  expect(parseEnvBlock("=C:=C:\\x\0Path=C:\\w\0A=1=2\0\0")).toEqual({ Path: "C:\\w", A: "1=2" });
});

test("P18-S7：会话环境以登录环境为底，只补回终端身份、Claude Dock、代理与会话变量；NO_COLOR 等注入变量不传给 claude", () => {
  setLoginEnvProvider(() => ({ Path: "C:\\login", USERPROFILE: "C:\\Users\\u", TEMP: "C:\\t", https_proxy: "old" }));
  const proc = {
    PATH: "C:\\agent;C:\\login", NO_COLOR: "1", AI_AGENT: "x", DISABLE_AUTOUPDATER: "1", GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true",
    WT_SESSION: "s1", WT_PROFILE_ID: "p1", CLAUDEDOCK_HOME: "C:\\h", FAKE_X: "1", HTTPS_PROXY: "http://p", SESSIONNAME: "Console",
    CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1",
  };
  const env = sessionBaseEnv(proc);
  expect(env.Path).toBe("C:\\login");
  expect(env.PATH).toBeUndefined();
  for (const k of ["NO_COLOR", "AI_AGENT", "DISABLE_AUTOUPDATER", "GIT_TERMINAL_PROMPT", "GIT_EDITOR", "CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION"]) expect(env[k]).toBeUndefined();
  expect(env).toMatchObject({ WT_SESSION: "s1", WT_PROFILE_ID: "p1", CLAUDEDOCK_HOME: "C:\\h", FAKE_X: "1", HTTPS_PROXY: "http://p", SESSIONNAME: "Console", USERPROFILE: "C:\\Users\\u" });
  expect(env.https_proxy).toBeUndefined(); // 同名不同大小写：以当前进程的为准，不留两份
  // config.env 最后叠加，可显式设置任何变量（包括 NO_COLOR）
  expect(buildClaudeEnv(env, { NO_COLOR: "1", MY_VAR: "v" })).toMatchObject({ NO_COLOR: "1", MY_VAR: "v" });
});

test("P18-S7：取不到登录环境时退回当前进程环境，但去掉已知注入变量", () => {
  setLoginEnvProvider(() => null);
  const env = sessionBaseEnv({ PATH: "C:\\a", NO_COLOR: "1", GIT_EDITOR: "true", KEEP: "k" });
  expect(env).toEqual({ PATH: "C:\\a", KEEP: "k" });
});

test.skipIf(process.platform !== "win32")("P18-S7：Windows 上能取到当前用户的登录环境", () => {
  const env = loginEnvironment();
  expect(env).not.toBeNull();
  const keys = Object.keys(env!).map((k) => k.toUpperCase());
  expect(keys).toContain("PATH");
  expect(keys).toContain("USERPROFILE");
  expect(keys).not.toContain("NO_COLOR");
  expect(keys).not.toContain("CLAUDECODE");
});
