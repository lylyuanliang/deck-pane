// 极简 Markdown 解析：只支持插件说明里实际会用的语法
//
// 为什么不用完整 Markdown 库：说明来自第三方包，渲染面越小越安全。
// 这里只产出纯数据结构（含安全的行内粗体/行内代码切片），**不做行内 HTML/外链渲染**，前端也只按 React 文本节点输出。

export type DetailBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "bullets"; items: string[] }
  | { type: "ordered"; items: string[] }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "quote"; text: string }
  | { type: "hr" }
  | { type: "code"; text: string }
  | { type: "paragraph"; text: string };

export type InlineSegment =
  | { type: "text"; text: string }
  | { type: "bold"; text: string }
  | { type: "code"; text: string };

/** 解析安全的行内切片：仅识别 `**加粗**` 与 `` `行内代码` ``，原始 HTML 一律保持纯文本 */
export function parseInlineMarkdown(source: string): InlineSegment[] {
  if (!source) return [];
  const segments: InlineSegment[] = [];
  const pattern = /`([^`]+)`|\*\*([^*\n]+)\*\*/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: "text", text: source.slice(lastIndex, match.index) });
    }
    if (match[1] !== undefined) {
      segments.push({ type: "code", text: match[1] });
    } else if (match[2] !== undefined) {
      segments.push({ type: "bold", text: match[2] });
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < source.length) {
    segments.push({ type: "text", text: source.slice(lastIndex) });
  }
  return segments;
}

/** 切分 Markdown 表格行单元格（支持首尾可选 `|`） */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  return inner.split("|").map((cell) => cell.trim());
}

/** 判断是否为 Markdown 表格分隔行（如 `| --- | :--- |`） */
function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

export function parseMarkdownLite(source: string): DetailBlock[] {
  const blocks: DetailBlock[] = [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let paragraph: string[] = [];
  let bullets: string[] = [];
  let ordered: string[] = [];
  let quotes: string[] = [];
  let code: string[] | null = null;

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ type: "paragraph", text: paragraph.join(" ").trim() });
      paragraph = [];
    }
  };
  const flushBullets = () => {
    if (bullets.length > 0) {
      blocks.push({ type: "bullets", items: bullets });
      bullets = [];
    }
  };
  const flushOrdered = () => {
    if (ordered.length > 0) {
      blocks.push({ type: "ordered", items: ordered });
      ordered = [];
    }
  };
  const flushQuotes = () => {
    if (quotes.length > 0) {
      blocks.push({ type: "quote", text: quotes.join(" ").trim() });
      quotes = [];
    }
  };
  const flushAll = () => {
    flushParagraph();
    flushBullets();
    flushOrdered();
    flushQuotes();
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\s+$/, "");

    if (code !== null) {
      if (/^\s*```/.test(line)) {
        blocks.push({ type: "code", text: code.join("\n") });
        code = null;
      } else {
        code.push(raw);
      }
      continue;
    }

    if (/^\s*```/.test(line)) {
      flushAll();
      code = [];
      continue;
    }

    if (!line.trim()) {
      flushAll();
      continue;
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      flushAll();
      blocks.push({ type: "hr" });
      continue;
    }

    // GFM 表格：当前行含 `|` 且下一行为 `| --- |` 分隔行
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      flushAll();
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i].replace(/\s+$/, "");
        if (!rowLine.trim() || !rowLine.includes("|")) {
          i -= 1;
          break;
        }
        rows.push(splitTableRow(rowLine));
        i += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushAll();
      blocks.push({
        type: "heading",
        level: heading[1].length,
        text: heading[2].trim(),
      });
      continue;
    }

    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      flushParagraph();
      flushBullets();
      flushOrdered();
      quotes.push(quote[1].trim());
      continue;
    }

    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (bullet) {
      flushParagraph();
      flushOrdered();
      flushQuotes();
      bullets.push(bullet[1].trim());
      continue;
    }

    const ord = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ord) {
      flushParagraph();
      flushBullets();
      flushQuotes();
      ordered.push(ord[1].trim());
      continue;
    }

    // 其它行都当普通段落，连续行合并成一段
    flushBullets();
    flushOrdered();
    flushQuotes();
    paragraph.push(line.trim());
  }

  if (code !== null) blocks.push({ type: "code", text: code.join("\n") });
  flushAll();
  return blocks;
}
