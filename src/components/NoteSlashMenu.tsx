// 随笔编辑器 `/` 斜杠快捷块菜单（固定锚定在工具栏下方，避开 textarea 中文折行定位偏差）
import { useEffect, useRef } from "react";
import type { SlashTemplate } from "../shared/noteMarkdownHelpers";

interface Props {
  items: SlashTemplate[];
  activeIndex: number;
  query: string;
  onSelect: (template: SlashTemplate) => void;
  onHover: (index: number) => void;
}

/** 斜杠快捷块菜单组件 */
export function NoteSlashMenu({
  items,
  activeIndex,
  query,
  onSelect,
  onHover,
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // 键盘 ↑/↓ 切换高亮项时自动滚动菜单容器，确保当前项始终可见
  useEffect(() => {
    if (activeIndex === 0 && containerRef.current) {
      containerRef.current.scrollTop = 0;
      return;
    }
    itemRefs.current[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, items.length]);

  return (
    <div
      ref={containerRef}
      data-testid="note-slash-menu"
      className="absolute left-3 top-2 z-20 w-64 max-h-60 overflow-y-auto rounded-xl border td-border-soft td-modal-surface shadow-xl p-1.5 text-xs"
    >
      <div className="px-2 py-1 text-[11px] text-[var(--td-text-muted)] border-b td-border-subtle mb-1">
        {query ? `匹配「/${query}」` : "插入 Markdown 块（↑↓ 选择 · Enter 确认）"}
      </div>
      {items.length === 0 ? (
        <div className="px-2 py-3 text-center text-[11px] text-[var(--td-text-muted)]">
          无匹配命令
        </div>
      ) : (
        <ul className="space-y-0.5">
          {items.map((item, index) => {
            const active = index === activeIndex;
            return (
              <li key={item.id}>
                <button
                  ref={(el) => {
                    itemRefs.current[index] = el;
                  }}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onSelect(item);
                  }}
                  onMouseEnter={() => onHover(index)}
                  className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-left transition ${
                    active
                      ? "bg-[var(--td-accent)] text-white"
                      : "text-[var(--td-text-primary)]"
                  }`}
                >
                  <span className="font-medium truncate">{item.label}</span>
                  <span
                    className={`font-mono text-[10px] truncate ${
                      active ? "text-white/85" : "text-[var(--td-text-muted)]"
                    }`}
                  >
                    {item.desc}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
