// 插件说明（DETAIL.md）的极简渲染
import { describe, expect, it } from "vitest";
import { parseInlineMarkdown, parseMarkdownLite } from "../shared/markdownLite";

describe("parseMarkdownLite", () => {
  it("识别标题层级", () => {
    const blocks = parseMarkdownLite("# 一级\n## 二级\n###### 六级");
    expect(blocks).toEqual([
      { type: "heading", level: 1, text: "一级" },
      { type: "heading", level: 2, text: "二级" },
      { type: "heading", level: 6, text: "六级" },
    ]);
  });

  it("连续列表项合并成一个列表块", () => {
    const blocks = parseMarkdownLite("- 一\n- 二\n* 三");
    expect(blocks).toEqual([{ type: "bullets", items: ["一", "二", "三"] }]);
  });

  it("代码块原样保留（含空行）", () => {
    const blocks = parseMarkdownLite("```\nconst a = 1;\n\nconsole.log(a);\n```");
    expect(blocks).toEqual([
      { type: "code", text: "const a = 1;\n\nconsole.log(a);" },
    ]);
  });

  it("连续普通行合并成一段，空行分段", () => {
    const blocks = parseMarkdownLite("第一行\n第二行\n\n另一段");
    expect(blocks).toEqual([
      { type: "paragraph", text: "第一行 第二行" },
      { type: "paragraph", text: "另一段" },
    ]);
  });

  it("未闭合的代码块不会丢内容", () => {
    const blocks = parseMarkdownLite("```js\n未闭合");
    expect(blocks).toEqual([{ type: "code", text: "未闭合" }]);
  });

  it("空输入返回空数组；CRLF 也能解析", () => {
    expect(parseMarkdownLite("")).toEqual([]);
    expect(parseMarkdownLite("# 标题\r\n- 项")).toEqual([
      { type: "heading", level: 1, text: "标题" },
      { type: "bullets", items: ["项"] },
    ]);
  });

  it("不渲染行内 HTML：尖括号原样留在文本里", () => {
    const blocks = parseMarkdownLite("正文 <img src=x onerror=alert(1)> 结束");
    expect(blocks).toEqual([
      { type: "paragraph", text: "正文 <img src=x onerror=alert(1)> 结束" },
    ]);
  });

  it("支持有序列表、引用、分割线与 GFM 表格", () => {
    const md = [
      "1. 第一步",
      "2. 第二步",
      "",
      "> 提示说明",
      "",
      "---",
      "",
      "| 名称 | 默认 |",
      "| :--- | :--- |",
      "| 昵称 | 小橘 |",
    ].join("\n");
    expect(parseMarkdownLite(md)).toEqual([
      { type: "ordered", items: ["第一步", "第二步"] },
      { type: "quote", text: "提示说明" },
      { type: "hr" },
      { type: "table", headers: ["名称", "默认"], rows: [["昵称", "小橘"]] },
    ]);
  });

  it("行内解析仅识别加粗与行内代码，原始 HTML 保留纯文本", () => {
    expect(parseInlineMarkdown("开启 **实时同步** 并调用 `bus.call` <b>x</b>")).toEqual([
      { type: "text", text: "开启 " },
      { type: "bold", text: "实时同步" },
      { type: "text", text: " 并调用 " },
      { type: "code", text: "bus.call" },
      { type: "text", text: " <b>x</b>" },
    ]);
  });
});
