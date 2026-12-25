// 随笔速记 Markdown 纯函数工具单元测试
import { describe, expect, it } from "vitest";
import {
  applyToolbarAction,
  computeSmartEnter,
  computeSmartTab,
  detectSlashTrigger,
  filterSlashTemplates,
  formatRelativeTime,
  parseQuickNoteInput,
  stripMarkdownPreview,
  toggleMarkdownTaskByIndex,
} from "../shared/noteMarkdownHelpers";

describe("noteMarkdownHelpers", () => {
  it("stripMarkdownPreview 去重复标题并剥离 Markdown 符号", () => {
    expect(stripMarkdownPreview("- 这是一条随笔", "这是一条随笔")).toBe("");
    expect(
      stripMarkdownPreview(
        "- 这是一条随笔\n- **第二行** [链接](https://example.com)",
        "这是一条随笔",
      ),
    ).toBe("第二行 链接");
    expect(stripMarkdownPreview("## 标题\n> 引用说明", "标题")).toBe("引用说明");
  });

  it("parseQuickNoteInput 提取标签并保留原始正文", () => {
    const parsed = parseQuickNoteInput("- 修复热区失效 #运维 #紧急 #运维");
    expect(parsed.title).toBe("修复热区失效");
    expect(parsed.tags).toEqual(["运维", "紧急"]);
    expect(parsed.body).toBe("- 修复热区失效 #运维 #紧急 #运维");
  });

  it("toggleMarkdownTaskByIndex 精确翻转目标任务且跳过围栏代码块", () => {
    const md = [
      "- [ ] 第一项",
      "```md",
      "- [ ] 代码示例不应被改",
      "```",
      "- [x] 第二项",
      "~~~markdown",
      "- [ ] 波浪代码块也不应被改",
      "~~~",
      "- [ ] 第三项",
    ].join("\n");

    const once = toggleMarkdownTaskByIndex(md, 1, false);
    expect(once).toContain("- [ ] 第一项");
    expect(once).toContain("- [ ] 代码示例不应被改");
    expect(once).toContain("- [ ] 第二项");
    expect(once).toContain("- [ ] 波浪代码块也不应被改");
    expect(once).toContain("- [ ] 第三项");

    const twice = toggleMarkdownTaskByIndex(once, 2, true);
    expect(twice).toContain("- [x] 第三项");
    expect(twice).toContain("- [ ] 代码示例不应被改");
  });

  it("detectSlashTrigger 与 filterSlashTemplates 正确匹配斜杠命令", () => {
    expect(detectSlashTrigger("hello world", 11)).toBeNull();
    expect(detectSlashTrigger("http://a/b", 10)).toBeNull();
    expect(detectSlashTrigger("/to", 3)).toEqual({
      start: 0,
      end: 3,
      query: "to",
    });
    expect(detectSlashTrigger("前缀 /co", 6)).toEqual({
      start: 3,
      end: 6,
      query: "co",
    });
    const matched = filterSlashTemplates("todo");
    expect(matched.some((item) => item.id === "task")).toBe(true);
  });

  it("computeSmartEnter 支持续行与空项退出", () => {
    expect(computeSmartEnter("- 列表项", 5, 5)?.value).toBe("- 列表项\n- ");
    expect(computeSmartEnter("1. 第一条", 6, 6)?.value).toBe("1. 第一条\n2. ");
    expect(computeSmartEnter("- [x] 已完成", 9, 9)?.value).toBe("- [x] 已完成\n- [ ] ");
    expect(computeSmartEnter("> 引用", 4, 4)?.value).toBe("> 引用\n> ");

    // 空项再按一次回车退出列表
    expect(computeSmartEnter("- ", 2, 2)?.value).toBe("");
    expect(computeSmartEnter("- [ ] ", 6, 6)?.value).toBe("");
    expect(computeSmartEnter("3. ", 3, 3)?.value).toBe("");
    expect(computeSmartEnter("> ", 2, 2)?.value).toBe("");
  });

  it("computeSmartTab 支持单行与多行缩进/反缩进", () => {
    const indented = computeSmartTab("第一行\n第二行", 0, 7, false);
    expect(indented.value).toBe("  第一行\n  第二行");
    const outdented = computeSmartTab(indented.value, 0, indented.value.length, true);
    expect(outdented.value).toBe("第一行\n第二行");
  });

  it("applyToolbarAction 包裹选中文本并填入剪贴板 URL", () => {
    const bold = applyToolbarAction("你好世界", 0, 2, "bold");
    expect(bold.value).toBe("**你好**世界");
    expect(bold.selectionStart).toBe(2);
    expect(bold.selectionEnd).toBe(4);

    const link = applyToolbarAction(
      "访问官网",
      2,
      4,
      "link",
      "https://github.com/lylyuanliang/deck-pane",
    );
    expect(link.value).toBe("访问[官网](https://github.com/lylyuanliang/deck-pane)");
  });

  it("formatRelativeTime 输出紧凑中文时间", () => {
    const now = 1_766_650_000;
    expect(formatRelativeTime(now - 20, now)).toBe("刚刚");
    expect(formatRelativeTime(now - 180, now)).toBe("3 分钟前");
    expect(formatRelativeTime(undefined, now)).toBe("");
  });
});
