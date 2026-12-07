import { describe, expect, test } from "bun:test";
import { createElement, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Block } from "@claudedock/shared";
import { AssistantBlock, CodeBlock, MARKDOWN_COMPONENTS, REMARK_PLUGINS } from "../src/components/blocks/blocks";

describe("CodeBlock 稳定性与样式回归", () => {
  test("MARKDOWN_COMPONENTS 与 REMARK_PLUGINS 为稳定顶层引用且正确区分行内/块级代码", () => {
    expect(Array.isArray(REMARK_PLUGINS)).toBe(true);
    expect(REMARK_PLUGINS.length).toBeGreaterThan(0);
    expect(typeof MARKDOWN_COMPONENTS.code).toBe("function");
    expect(typeof MARKDOWN_COMPONENTS.pre).toBe("function");
    expect(typeof MARKDOWN_COMPONENTS.table).toBe("function");

    const codeRenderer = MARKDOWN_COMPONENTS.code as (props: { children?: unknown; className?: string }) => unknown;
    const inlineEl = codeRenderer({ children: "const x = 1;" });
    expect(isValidElement(inlineEl)).toBe(true);
    if (isValidElement(inlineEl)) {
      expect(inlineEl.type).toBe("code");
      expect((inlineEl.props as { className?: string }).className).toBe("inline-code");
    }

    const blockEl1 = codeRenderer({ className: "language-ts", children: "const a = 1;\n" });
    const blockEl2 = codeRenderer({ className: "language-ts", children: "const a = 2;\n" });
    expect(isValidElement(blockEl1) && isValidElement(blockEl2)).toBe(true);
    if (isValidElement(blockEl1) && isValidElement(blockEl2)) {
      expect(blockEl1.type).toBe(CodeBlock);
      expect(blockEl2.type).toBe(CodeBlock);
      expect((blockEl1.props as { code?: string }).code).toBe("const a = 1;");
    }
  });

  test("AssistantBlock 渲染代码块工具栏与表格横向容器", () => {
    const block: Extract<Block, { kind: "assistant" }> = {
      id: "a1",
      seq: 1,
      order: 0,
      ts: 1000,
      kind: "assistant",
      markdown: "```ts\nconst longLine = 'a'.repeat(200);\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |\n",
      final: true,
    };
    const html = renderToStaticMarkup(createElement(AssistantBlock, { block }));
    expect(html).toContain('class="codewrap"');
    expect(html).toContain('class="codebar"');
    expect(html).toContain('class="mini-btn"');
    expect(html).toContain(">复制<");
    expect(html).toContain(">换行<");
    expect(html).toContain('class="md-table-wrap"');
  });

  test("浅色主题代码块使用柔和浅色底而非纯黑，且 .mini-btn 为紧凑尺寸", () => {
    const css = readFileSync(resolve(import.meta.dir, "../src/styles.css"), "utf8");
    const rootBlock = css.slice(0, css.indexOf(':root[data-theme="dark"]'));
    expect(rootBlock).not.toContain("--code-bg: #0b1220");
    expect(rootBlock).toContain("--code-bg: #f1f5f9");
    expect(rootBlock).toContain("--code-bar-bg:");
    expect(rootBlock).toContain("--code-border:");
    expect(css).toMatch(/\.mini-btn\s*\{[^}]*font-size:\s*12px/);
    expect(css).toMatch(/\.mini-btn\s*\{[^}]*min-height:\s*26px/);
  });
});
