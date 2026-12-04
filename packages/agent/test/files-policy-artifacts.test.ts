import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, type DockConfig } from "../src/config";
import { checkReadAccess, checkWriteAccess, isHardBlocked } from "../src/daemon/files/policy";
import { DEFAULT_UPLOAD_INSTRUCTION, formatUploadPrompt, sanitizeFileName } from "../src/daemon/files/uploads";
import { ArtifactTracker } from "../src/session/artifacts";
import { uploadsDir } from "../src/paths";

const root = mkdtempSync(join(tmpdir(), "cd-r12-policy-"));
afterAll(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

describe("R12 路径安全策略与跨目录产物追踪", () => {
  const home = join(root, "home");
  const workDir = join(root, "work");
  const linkedRw = join(root, "linked-rw");
  const linkedRo = join(root, "linked-ro");
  const externalDir = join(root, "external");
  const exactHome = join(root, "fake-user-home");

  mkdirSync(join(home, "state"), { recursive: true });
  mkdirSync(uploadsDir(home), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(linkedRw, { recursive: true });
  mkdirSync(linkedRo, { recursive: true });
  mkdirSync(externalDir, { recursive: true });
  mkdirSync(join(exactHome, ".ssh"), { recursive: true });

  writeFileSync(join(home, "config.json"), '{"deviceToken":"secret"}');
  writeFileSync(join(home, "state", "identity.json"), '{"e2eKey":"secret"}');
  const upFile = join(uploadsDir(home), "shot.png");
  writeFileSync(upFile, "png");
  const workFile = join(workDir, "readme.md");
  writeFileSync(workFile, "# work");
  const linkedRwFile = join(linkedRw, "out.md");
  writeFileSync(linkedRwFile, "# linked rw");
  const linkedRoFile = join(linkedRo, "ref.md");
  writeFileSync(linkedRoFile, "# linked ro");
  const extArtifact = join(externalDir, "report.md");
  writeFileSync(extArtifact, "# external artifact");
  const extSibling = join(externalDir, "sibling.png");
  writeFileSync(extSibling, "sibling");
  const sshKey = join(exactHome, ".ssh", "id_rsa");
  writeFileSync(sshKey, "PRIVATE");
  const homeDirect = join(exactHome, "note.txt");
  writeFileSync(homeDirect, "ok");

  const baseCfg: DockConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    workDirs: [workDir],
    workDirsExact: [exactHome],
    linkedDirs: [
      { path: linkedRw, label: "关联可写", readOnly: false },
      { path: linkedRo, label: "关联只读", readOnly: true },
    ],
    allowAnyDir: false,
  };

  test("硬黑名单：即使 allowAnyDir=true 也严禁读写自身配置/凭据，仅放行 state/uploads", () => {
    const anyCfg = { ...baseCfg, allowAnyDir: true };
    expect(isHardBlocked(join(home, "config.json"), home)).toBe(true);
    expect(isHardBlocked(join(home, "state", "identity.json"), home)).toBe(true);
    expect(checkReadAccess(join(home, "config.json"), { home, config: anyCfg }).ok).toBe(false);
    expect(checkWriteAccess(join(home, "state"), { home, config: anyCfg }).ok).toBe(false);

    expect(isHardBlocked(upFile, home)).toBe(false);
    expect(checkReadAccess(upFile, { home, config: baseCfg }).ok).toBe(true);
    expect(checkWriteAccess(uploadsDir(home), { home, config: baseCfg }).ok).toBe(true);
  });

  test("拒绝 UNC 路径、相对路径、保留设备名及 workDirsExact 下的敏感目录", () => {
    const ctx = { home, config: baseCfg };
    expect(checkReadAccess("\\\\evil\\share\\a.txt", ctx).ok).toBe(false);
    expect(checkReadAccess("relative\\a.txt", ctx).ok).toBe(false);
    expect(checkReadAccess(join(workDir, "CON.txt"), ctx).ok).toBe(false);
    expect(checkReadAccess(sshKey, ctx).ok).toBe(false);
    expect(checkReadAccess(homeDirect, ctx).ok).toBe(true);
  });

  test("关联目录读写权限与外部产物只读白名单正确生效", () => {
    const ctx = {
      home,
      config: baseCfg,
      artifactFiles: [extArtifact],
      artifactDirs: [externalDir],
    };
    expect(checkReadAccess(linkedRwFile, ctx).ok).toBe(true);
    expect(checkWriteAccess(linkedRw, ctx).ok).toBe(true);
    expect(checkReadAccess(linkedRoFile, ctx).ok).toBe(true);
    const roWrite = checkWriteAccess(linkedRo, ctx);
    expect(roWrite.ok).toBe(false);
    expect(roWrite.code).toBe("read_only");

    // 外部产物及其同级文件允许只读，但不允许写入
    expect(checkReadAccess(extArtifact, ctx).ok).toBe(true);
    expect(checkReadAccess(extSibling, ctx).ok).toBe(true);
    expect(checkWriteAccess(externalDir, ctx).ok).toBe(false);

    // 未授权的其他外部目录拒绝
    const otherDir = join(root, "secret-other");
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, "x.txt"), "x");
    expect(checkReadAccess(join(otherDir, "x.txt"), ctx).ok).toBe(false);
  });

  test("ArtifactTracker 准确归类 cwd / linked / external 产物并校验存在性", () => {
    const tracker = new ArtifactTracker({
      home,
      cwd: workDir,
      sessionId: "s-1",
      sessionTitle: "work · s-1",
      linkedDirs: [linkedRw],
    });
    tracker.observeToolResult("Write", { file_path: workFile }, { ok: true });
    tracker.observeToolResult("Edit", { file_path: linkedRwFile }, { ok: true });
    tracker.observeToolResult("Bash", { command: "gen" }, { stdout: `已生成报告：${extArtifact}\n不存在路径：${join(externalDir, "ghost.md")}` });
    // 弱信号不应把已创建的 created 降级为 mentioned
    tracker.observeFinalMessage(`完成，见 ${workFile} 与 ${extSibling}`);

    const list = tracker.all();
    const byPath = new Map(list.map((a) => [a.path.toLowerCase(), a]));
    expect(byPath.get(workFile.toLowerCase())?.scope).toBe("cwd");
    expect(byPath.get(workFile.toLowerCase())?.action).toBe("created");
    expect(byPath.get(linkedRwFile.toLowerCase())?.scope).toBe("linked");
    expect(byPath.get(linkedRwFile.toLowerCase())?.action).toBe("modified");
    expect(byPath.get(extArtifact.toLowerCase())?.scope).toBe("external");
    expect(byPath.get(extSibling.toLowerCase())?.scope).toBe("external");
    expect(byPath.has(join(externalDir, "ghost.md").toLowerCase())).toBe(false);
  });

  test("uploads 命名清洗与默认分析提示格式化", () => {
    expect(sanitizeFileName("../../CON.txt")).not.toContain("..");
    const noCap = formatUploadPrompt([{ path: upFile, size: 2048, mime: "image/png" }]);
    expect(noCap).toContain(upFile);
    expect(noCap).toContain(DEFAULT_UPLOAD_INSTRUCTION);
    const withCap = formatUploadPrompt([{ path: upFile, size: 2048, mime: "image/png" }], "请修复里面的报错");
    expect(withCap).toContain("请修复里面的报错");
    expect(withCap).not.toContain(DEFAULT_UPLOAD_INSTRUCTION);
  });
});
