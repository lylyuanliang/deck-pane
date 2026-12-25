// 随笔速记 Markdown 纯函数工具集（摘要清洗、快速录入解析、任务清单翻转、快捷模板与编辑辅助）

/** 斜杠 `/` 快捷块模板定义 */
export interface SlashTemplate {
  id: string;
  label: string;
  keywords: string[];
  desc: string;
  /** 插入文本（不含触发前缀 `/`） */
  insertText: string;
  /** 插入后光标相对起始位置的偏移（用于落入占位内容） */
  cursorOffset?: number;
  /** 插入后选中长度 */
  selectLength?: number;
}

/** 快捷编写与语法速查共用的高频 Markdown 模板列表 */
export const SLASH_TEMPLATES: SlashTemplate[] = [
  {
    id: "h2",
    label: "二级标题",
    keywords: ["h2", "heading", "title", "biaoti"],
    desc: "## 小节标题",
    insertText: "## 小节标题",
    cursorOffset: 3,
    selectLength: 4,
  },
  {
    id: "h3",
    label: "三级标题",
    keywords: ["h3", "sub", "heading"],
    desc: "### 子标题",
    insertText: "### 子标题",
    cursorOffset: 4,
    selectLength: 3,
  },
  {
    id: "bullet",
    label: "无序列表",
    keywords: ["ul", "list", "bullet", "liebiao"],
    desc: "- 列表项",
    insertText: "- ",
  },
  {
    id: "ordered",
    label: "有序列表",
    keywords: ["ol", "num", "order", "youxu"],
    desc: "1. 列表项",
    insertText: "1. ",
  },
  {
    id: "task",
    label: "任务清单",
    keywords: ["todo", "task", "check", "daiban"],
    desc: "- [ ] 待办事项",
    insertText: "- [ ] ",
  },
  {
    id: "quote",
    label: "引用块",
    keywords: ["quote", "yinyong", "bq"],
    desc: "> 引用说明",
    insertText: "> ",
  },
  {
    id: "code",
    label: "代码块",
    keywords: ["code", "daima", "pre"],
    desc: "```language",
    insertText: "```text\n\n```",
    cursorOffset: 8,
  },
  {
    id: "table",
    label: "表格",
    keywords: ["table", "tb", "biaoge"],
    desc: "2×2 GFM 表格",
    insertText: "| 列 1 | 列 2 |\n| --- | --- |\n| 内容 | 说明 |",
    cursorOffset: 2,
    selectLength: 3,
  },
  {
    id: "hr",
    label: "分割线",
    keywords: ["hr", "divider", "line", "fengexian"],
    desc: "---",
    insertText: "---\n",
  },
  {
    id: "link",
    label: "链接",
    keywords: ["link", "url", "lianjie"],
    desc: "[文本](https://...)",
    insertText: "[链接文字](https://example.com)",
    cursorOffset: 1,
    selectLength: 4,
  },
  {
    id: "date",
    label: "今日日期",
    keywords: ["date", "today", "riqi"],
    desc: "YYYY-MM-DD",
    insertText: "",
  },
];

/** `?` 语法速查项定义 */
export interface SyntaxCheatItem {
  id: string;
  label: string;
  syntax: string;
  shortcut?: string;
  templateId: string;
}

/** 语法速查浮层展示的高频语法与快捷键 */
export const SYNTAX_CHEAT_ITEMS: SyntaxCheatItem[] = [
  { id: "h2", label: "标题", syntax: "## 标题", templateId: "h2" },
  { id: "bold", label: "加粗", syntax: "**文字**", shortcut: "Ctrl+B", templateId: "bold" },
  { id: "italic", label: "斜体", syntax: "*文字*", shortcut: "Ctrl+I", templateId: "italic" },
  { id: "code-inline", label: "行内代码", syntax: "`code`", shortcut: "Ctrl+`", templateId: "code-inline" },
  { id: "task", label: "任务清单", syntax: "- [ ] 待办", templateId: "task" },
  { id: "quote", label: "引用", syntax: "> 说明", templateId: "quote" },
  { id: "code", label: "代码块", syntax: "```lang", templateId: "code" },
  { id: "link", label: "链接", syntax: "[文字](URL)", shortcut: "Ctrl+K", templateId: "link" },
];

/** 获取本地今日日期 YYYY-MM-DD */
export function formatTodayDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** 解析模板实际插入文本（动态日期实时计算） */
export function resolveSlashTemplateText(template: SlashTemplate, now?: Date): string {
  if (template.id === "date") {
    return formatTodayDate(now);
  }
  return template.insertText;
}

/** 按关键字过滤 `/` 快捷块模板 */
export function filterSlashTemplates(query: string): SlashTemplate[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return SLASH_TEMPLATES;
  }
  return SLASH_TEMPLATES.filter((item) => {
    if (item.label.toLowerCase().includes(q)) {
      return true;
    }
    if (item.desc.toLowerCase().includes(q)) {
      return true;
    }
    return item.keywords.some((kw) => kw.includes(q));
  });
}

/** 识别光标前的 `/` 快捷命令触发位置与过滤词 */
export interface SlashTrigger {
  /** `/` 字符在全文中的起始索引 */
  start: number;
  /** 光标结束索引 */
  end: number;
  /** `/` 后紧跟的过滤词 */
  query: string;
}

export function detectSlashTrigger(text: string, cursorPos: number): SlashTrigger | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  const lineStart = before.lastIndexOf("\n") + 1;
  const linePrefix = before.slice(lineStart);
  const match = /(?:^|\s)\/([^\s/]*)$/.exec(linePrefix);
  if (!match) {
    return null;
  }
  const slashLocalIdx = match[0].lastIndexOf("/");
  const start = lineStart + match.index + slashLocalIdx;
  return {
    start,
    end: safeCursor,
    query: match[1] ?? "",
  };
}

/** 从 Markdown 正文提取干净且不与标题重复的单行摘要 */
export function stripMarkdownPreview(body: string, title: string): string {
  const normalizedTitle = title.trim();
  const lines = body
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) =>
      line
        .replace(/^```[\w-]*\s*$/, "")
        .replace(/^#{1,6}\s+/, "")
        .replace(/^>\s?/, "")
        .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/, "")
        .replace(/^\s*[-*+]\s+/, "")
        .replace(/^\s*\d+\.\s+/, "")
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[*_`~]/g, "")
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^\|?[\s:-]+\|[\s|:-]*$/.test(line));

  const distinct = lines.find((line) => line !== normalizedTitle);
  if (distinct) {
    return distinct;
  }
  return lines.length > 1 ? lines[1] : "";
}

/** 解析快速输入框内容：提取 `#标签`、清理标题前缀，同时保留用户输入正文原文 */
export function parseQuickNoteInput(raw: string): {
  title: string;
  tags: string[];
  body: string;
} {
  const trimmed = raw.trim();
  const tags: string[] = [];
  const seen = new Set<string>();
  const strippedTags = trimmed
    .replace(/(^|\s)#([^\s#]+)/g, (_match, prefix: string, tag: string) => {
      const cleanTag = tag.trim();
      if (cleanTag && !seen.has(cleanTag)) {
        seen.add(cleanTag);
        tags.push(cleanTag);
      }
      return prefix;
    })
    .replace(/\s{2,}/g, " ")
    .trim();

  const candidateTitle = (strippedTags || trimmed)
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s?/, "")
    .replace(/^[-*+]\s+\[[ xX]\]\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .trim();

  return {
    title: (candidateTitle || "未命名随笔").slice(0, 28),
    tags,
    body: trimmed,
  };
}

/** 按渲染顺序翻转第 `taskIndex` 个非围栏代码块内的 GFM 任务清单行 */
export function toggleMarkdownTaskByIndex(
  body: string,
  taskIndex: number,
  checked: boolean,
): string {
  if (taskIndex < 0) {
    return body;
  }
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  let fenceChar: string | null = null;
  let seen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (fenceChar === null) {
        fenceChar = marker;
      } else if (fenceChar === marker) {
        fenceChar = null;
      }
      continue;
    }
    if (fenceChar !== null) {
      continue;
    }
    const taskMatch = /^(\s*[-*+]\s+\[)([ xX])(\]\s+.*)$/.exec(line);
    if (!taskMatch) {
      continue;
    }
    if (seen === taskIndex) {
      lines[i] = `${taskMatch[1]}${checked ? "x" : " "}${taskMatch[3]}`;
      return lines.join(eol);
    }
    seen += 1;
  }
  return body;
}

/** 格式化 Unix 秒级时间戳为紧凑中文相对时间 */
export function formatRelativeTime(updatedAt?: number, nowSec: number = Math.floor(Date.now() / 1000)): string {
  if (!updatedAt || !Number.isFinite(updatedAt)) {
    return "";
  }
  const diff = Math.max(0, nowSec - updatedAt);
  if (diff < 60) {
    return "刚刚";
  }
  if (diff < 3600) {
    return `${Math.floor(diff / 60)} 分钟前`;
  }
  const date = new Date(updatedAt * 1000);
  const nowDate = new Date(nowSec * 1000);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (
    date.getFullYear() === nowDate.getFullYear() &&
    date.getMonth() === nowDate.getMonth() &&
    date.getDate() === nowDate.getDate()
  ) {
    return `${hh}:${mm}`;
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  if (date.getFullYear() === nowDate.getFullYear()) {
    return `${month}-${day}`;
  }
  return `${date.getFullYear()}-${month}-${day}`;
}

/** 编辑结果（更新文本及新选区） */
export interface TextEditResult {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

/** 替换指定范围并计算新光标位置 */
export function replaceTextRange(
  value: string,
  start: number,
  end: number,
  insertText: string,
  cursorOffset?: number,
  selectLength?: number,
): TextEditResult {
  const nextValue = value.slice(0, start) + insertText + value.slice(end);
  const nextStart =
    cursorOffset !== undefined ? start + cursorOffset : start + insertText.length;
  const nextEnd =
    selectLength !== undefined && selectLength > 0 ? nextStart + selectLength : nextStart;
  return {
    value: nextValue,
    selectionStart: nextStart,
    selectionEnd: nextEnd,
  };
}

/** 对选区应用行内包裹或插入工具栏模板 */
export function applyToolbarAction(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  actionId: string,
  clipboardUrl?: string,
): TextEditResult {
  const selected = value.slice(selectionStart, selectionEnd);
  if (actionId === "bold") {
    const inner = selected || "加粗文本";
    return replaceTextRange(
      value,
      selectionStart,
      selectionEnd,
      `**${inner}**`,
      2,
      selected ? inner.length : inner.length,
    );
  }
  if (actionId === "italic") {
    const inner = selected || "斜体文本";
    return replaceTextRange(
      value,
      selectionStart,
      selectionEnd,
      `*${inner}*`,
      1,
      inner.length,
    );
  }
  if (actionId === "code-inline") {
    const inner = selected || "code";
    return replaceTextRange(
      value,
      selectionStart,
      selectionEnd,
      `\`${inner}\``,
      1,
      inner.length,
    );
  }
  if (actionId === "link") {
    const safeUrl = clipboardUrl && /^https?:\/\/\S+$/i.test(clipboardUrl.trim())
      ? clipboardUrl.trim()
      : "https://example.com";
    const label = selected || "链接文字";
    const inserted = `[${label}](${safeUrl})`;
    if (selected) {
      return replaceTextRange(
        value,
        selectionStart,
        selectionEnd,
        inserted,
        label.length + 3,
        safeUrl.length,
      );
    }
    return replaceTextRange(value, selectionStart, selectionEnd, inserted, 1, label.length);
  }

  const template = SLASH_TEMPLATES.find((item) => item.id === actionId);
  if (!template) {
    return { value, selectionStart, selectionEnd };
  }
  const rawInsert = resolveSlashTemplateText(template);
  const needsLeadingNewline =
    selectionStart > 0 &&
    value[selectionStart - 1] !== "\n" &&
    actionId !== "date";
  const prefix = needsLeadingNewline ? "\n" : "";
  const adjustedOffset =
    template.cursorOffset !== undefined ? template.cursorOffset + prefix.length : undefined;
  return replaceTextRange(
    value,
    selectionStart,
    selectionEnd,
    `${prefix}${rawInsert}`,
    adjustedOffset,
    template.selectLength,
  );
}

/** 回车智能续行：命中无序/有序/任务/引用列表时自动续前缀，空项时退出列表 */
export function computeSmartEnter(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): TextEditResult | null {
  if (selectionStart !== selectionEnd) {
    return null;
  }
  const lineStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
  const lineBeforeCursor = value.slice(lineStart, selectionStart);
  const lineEndIdx = value.indexOf("\n", selectionStart);
  const lineAfterCursor =
    lineEndIdx === -1 ? value.slice(selectionStart) : value.slice(selectionStart, lineEndIdx);

  const taskMatch = /^(\s*)([-*+])\s+\[[ xX]\]\s+(.*)$/.exec(lineBeforeCursor);
  if (taskMatch) {
    const [, indent, bullet, content] = taskMatch;
    if (!content.trim() && !lineAfterCursor.trim()) {
      return replaceTextRange(value, lineStart, selectionStart, "");
    }
    const nextPrefix = `\n${indent}${bullet} [ ] `;
    return replaceTextRange(value, selectionStart, selectionEnd, nextPrefix);
  }

  const orderedMatch = /^(\s*)(\d+)\.\s+(.*)$/.exec(lineBeforeCursor);
  if (orderedMatch) {
    const [, indent, numStr, content] = orderedMatch;
    if (!content.trim() && !lineAfterCursor.trim()) {
      return replaceTextRange(value, lineStart, selectionStart, "");
    }
    const nextNum = Number(numStr) + 1;
    return replaceTextRange(value, selectionStart, selectionEnd, `\n${indent}${nextNum}. `);
  }

  const bulletMatch = /^(\s*)([-*+])\s+(.*)$/.exec(lineBeforeCursor);
  if (bulletMatch) {
    const [, indent, bullet, content] = bulletMatch;
    if (!content.trim() && !lineAfterCursor.trim()) {
      return replaceTextRange(value, lineStart, selectionStart, "");
    }
    return replaceTextRange(value, selectionStart, selectionEnd, `\n${indent}${bullet} `);
  }

  const quoteMatch = /^(\s*>+\s?)(.*)$/.exec(lineBeforeCursor);
  if (quoteMatch) {
    const [, prefix, content] = quoteMatch;
    if (!content.trim() && !lineAfterCursor.trim()) {
      return replaceTextRange(value, lineStart, selectionStart, "");
    }
    return replaceTextRange(value, selectionStart, selectionEnd, `\n${prefix}`);
  }

  return null;
}

/** Tab / Shift+Tab 缩进与反缩进（支持单行光标与多行选区） */
export function computeSmartTab(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  outdent: boolean,
): TextEditResult {
  const indentUnit = "  ";
  if (selectionStart === selectionEnd && !outdent) {
    return replaceTextRange(value, selectionStart, selectionEnd, indentUnit);
  }

  const blockStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
  const blockEndIdx = value.indexOf("\n", selectionEnd);
  const blockEnd = blockEndIdx === -1 ? value.length : blockEndIdx;
  const lines = value.slice(blockStart, blockEnd).split("\n");

  let startDelta = 0;
  let totalDelta = 0;
  const nextLines = lines.map((line, index) => {
    if (outdent) {
      const removed = line.startsWith("  ") ? 2 : line.startsWith(" ") || line.startsWith("\t") ? 1 : 0;
      if (index === 0) {
        startDelta = -Math.min(removed, Math.max(0, selectionStart - blockStart));
      }
      totalDelta -= removed;
      return line.slice(removed);
    }
    if (index === 0) {
      startDelta = indentUnit.length;
    }
    totalDelta += indentUnit.length;
    return `${indentUnit}${line}`;
  });

  const nextValue =
    value.slice(0, blockStart) + nextLines.join("\n") + value.slice(blockEnd);
  const nextStart = Math.max(blockStart, selectionStart + startDelta);
  const nextEnd = Math.max(nextStart, selectionEnd + totalDelta);
  return {
    value: nextValue,
    selectionStart: nextStart,
    selectionEnd: nextEnd,
  };
}
