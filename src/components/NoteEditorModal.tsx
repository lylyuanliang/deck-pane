// 随笔 Markdown 三模编辑弹窗（编辑 / 分栏 / 预览 + 全屏切换 + 5 项编写辅助 + 未保存保护）
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Maximize2, Shrink } from "lucide-react";
import { AiMarkdown } from "./AiMarkdown";
import { ModalPortal } from "./ModalPortal";
import { NoteSlashMenu } from "./NoteSlashMenu";
import {
  applyToolbarAction,
  computeSmartEnter,
  computeSmartTab,
  detectSlashTrigger,
  filterSlashTemplates,
  replaceTextRange,
  resolveSlashTemplateText,
  SYNTAX_CHEAT_ITEMS,
  toggleMarkdownTaskByIndex,
} from "../shared/noteMarkdownHelpers";
import type { SlashTemplate } from "../shared/noteMarkdownHelpers";

export interface EditingNoteDraft {
  id: string;
  title: string;
  tagsText: string;
  body: string;
  isNew?: boolean;
}

export type EditorMode = "edit" | "split" | "preview";

interface Props {
  initial: EditingNoteDraft;
  initialMode?: EditorMode;
  initialFullscreen?: boolean;
  isPinned: boolean;
  errorMsg: string | null;
  onClose: () => void;
  onSave: (draft: EditingNoteDraft, closeAfterSave: boolean) => Promise<boolean>;
  onDelete: (id: string) => void;
  onPin: (draft: EditingNoteDraft) => Promise<void>;
}

const TOOLBAR_BUTTONS: Array<{ id: string; label: string; title: string }> = [
  { id: "h2", label: "H2", title: "二级标题" },
  { id: "bold", label: "B", title: "加粗（Ctrl+B）" },
  { id: "italic", label: "I", title: "斜体（Ctrl+I）" },
  { id: "code-inline", label: "`c`", title: "行内代码（Ctrl+`）" },
  { id: "bullet", label: "• 列表", title: "无序列表" },
  { id: "task", label: "☑ 任务", title: "任务清单" },
  { id: "quote", label: "引用", title: "引用块" },
  { id: "code", label: "代码块", title: "围栏代码块" },
  { id: "table", label: "表格", title: "插入表格" },
  { id: "link", label: "链接", title: "插入链接（Ctrl+K）" },
  { id: "date", label: "日期", title: "插入今日日期" },
];

/** 三模 Markdown 随笔编辑弹窗 */
export function NoteEditorModal({
  initial,
  initialMode = "split",
  initialFullscreen = false,
  isPinned,
  errorMsg,
  onClose,
  onSave,
  onDelete,
  onPin,
}: Props) {
  const [mode, setMode] = useState<EditorMode>(initialMode);
  const [isFullscreen, setIsFullscreen] = useState(initialFullscreen);
  const [draft, setDraft] = useState<EditingNoteDraft>(initial);
  const [savedSnapshot, setSavedSnapshot] = useState<EditingNoteDraft>(initial);
  const [saving, setSaving] = useState(false);
  const [saveTip, setSaveTip] = useState<string | null>(null);
  const [showCheat, setShowCheat] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashState, setSlashState] = useState<{
    start: number;
    end: number;
    query: string;
  } | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const tipTimerRef = useRef<number | null>(null);

  const isDirty = useMemo(
    () =>
      draft.title !== savedSnapshot.title ||
      draft.tagsText !== savedSnapshot.tagsText ||
      draft.body !== savedSnapshot.body,
    [draft, savedSnapshot],
  );

  const slashItems = useMemo(
    () => (slashState ? filterSlashTemplates(slashState.query) : []),
    [slashState],
  );

  useEffect(() => {
    setSlashIndex(0);
  }, [slashState?.query]);

  useEffect(() => {
    return () => {
      if (tipTimerRef.current !== null) {
        window.clearTimeout(tipTimerRef.current);
      }
    };
  }, []);

  const flashSaveTip = useCallback((msg: string) => {
    setSaveTip(msg);
    if (tipTimerRef.current !== null) {
      window.clearTimeout(tipTimerRef.current);
    }
    tipTimerRef.current = window.setTimeout(() => {
      setSaveTip(null);
      tipTimerRef.current = null;
    }, 1800);
  }, []);

  const applyEditResult = useCallback(
    (result: { value: string; selectionStart: number; selectionEnd: number }) => {
      setDraft((prev) => ({ ...prev, body: result.value }));
      setConfirmDiscard(false);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(result.selectionStart, result.selectionEnd);
        }
      });
    },
    [],
  );

  const runToolbarAction = useCallback(
    async (actionId: string) => {
      const el = textareaRef.current;
      const start = el?.selectionStart ?? draft.body.length;
      const end = el?.selectionEnd ?? draft.body.length;
      let clipboardUrl: string | undefined;
      if (actionId === "link" && navigator.clipboard?.readText) {
        try {
          const clip = await navigator.clipboard.readText();
          if (/^https?:\/\/\S+$/i.test(clip.trim())) {
            clipboardUrl = clip.trim();
          }
        } catch {
          // 剪贴板读取受限时静默使用占位地址
        }
      }
      const next = applyToolbarAction(draft.body, start, end, actionId, clipboardUrl);
      setSlashState(null);
      setShowCheat(false);
      if (mode === "preview") {
        setMode("edit");
      }
      applyEditResult(next);
    },
    [applyEditResult, draft.body, mode],
  );

  const insertSlashTemplate = useCallback(
    (template: SlashTemplate) => {
      if (!slashState) {
        return;
      }
      const text = resolveSlashTemplateText(template);
      const next = replaceTextRange(
        draft.body,
        slashState.start,
        slashState.end,
        text,
        template.cursorOffset,
        template.selectLength,
      );
      setSlashState(null);
      applyEditResult(next);
    },
    [applyEditResult, draft.body, slashState],
  );

  const handleSave = useCallback(
    async (closeAfterSave: boolean) => {
      if (saving) {
        return;
      }
      setSaving(true);
      try {
        const ok = await onSave(draft, closeAfterSave);
        if (ok && !closeAfterSave) {
          setSavedSnapshot({ ...draft, isNew: false });
          setDraft((prev) => ({ ...prev, isNew: false }));
          setConfirmDiscard(false);
          flashSaveTip("已保存");
        }
      } finally {
        setSaving(false);
      }
    },
    [draft, flashSaveTip, onSave, saving],
  );

  const requestClose = useCallback(() => {
    if (slashState) {
      setSlashState(null);
      return;
    }
    if (showCheat) {
      setShowCheat(false);
      return;
    }
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [isDirty, onClose, showCheat, slashState]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave(false);
        return;
      }
      if (mod && e.key === "Enter") {
        e.preventDefault();
        void handleSave(true);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        requestClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [handleSave, requestClose]);

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextValue = e.target.value;
    const cursor = e.target.selectionStart ?? nextValue.length;
    setDraft((prev) => ({ ...prev, body: nextValue }));
    setConfirmDiscard(false);
    setSlashState(detectSlashTrigger(nextValue, cursor));
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashState && slashItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex((prev) => (prev + 1) % slashItems.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex((prev) => (prev - 1 + slashItems.length) % slashItems.length);
        return;
      }
      if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        insertSlashTemplate(slashItems[slashIndex] ?? slashItems[0]);
        return;
      }
    }

    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "b") {
      e.preventDefault();
      void runToolbarAction("bold");
      return;
    }
    if (mod && e.key.toLowerCase() === "i") {
      e.preventDefault();
      void runToolbarAction("italic");
      return;
    }
    if (mod && e.key.toLowerCase() === "k") {
      e.preventDefault();
      void runToolbarAction("link");
      return;
    }
    if (mod && e.key === "`") {
      e.preventDefault();
      void runToolbarAction("code-inline");
      return;
    }

    const el = e.currentTarget;
    if (e.key === "Tab") {
      e.preventDefault();
      const next = computeSmartTab(
        draft.body,
        el.selectionStart,
        el.selectionEnd,
        e.shiftKey,
      );
      applyEditResult(next);
      return;
    }

    if (e.key === "Enter" && !e.shiftKey && !mod) {
      const next = computeSmartEnter(draft.body, el.selectionStart, el.selectionEnd);
      if (next) {
        e.preventDefault();
        setSlashState(null);
        applyEditResult(next);
      }
    }
  };

  return (
    <ModalPortal>
      <div
        data-hit-region="modal"
        onClick={requestClose}
        className={`fixed inset-0 z-50 flex items-center justify-center td-backdrop ${
          isFullscreen ? "p-2 sm:p-3" : "p-4"
        }`}
      >
        <div
          role="dialog"
          aria-modal="true"
          onClick={(e) => e.stopPropagation()}
          className={`flex flex-col rounded-2xl border td-border-soft td-modal-surface shadow-2xl overflow-hidden text-xs text-[var(--td-text-primary)] ${
            isFullscreen
              ? "w-[96vw] h-[94vh] max-w-none max-h-none"
              : "w-full max-w-4xl max-h-[88vh]"
          }`}
        >
          {/* 弹窗标题与模式切换 */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b td-border-subtle td-surface-item shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <h3 className="text-sm font-semibold truncate">
                {draft.isNew ? "新建 Markdown 随笔" : "编辑 Markdown 随笔"}
              </h3>
              {isDirty && (
                <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-700 text-[11px] font-medium">
                  未保存
                </span>
              )}
              {saveTip && (
                <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-700 text-[11px] font-medium">
                  {saveTip}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <div className="flex items-center gap-0.5 p-0.5 rounded-lg border td-border-soft td-surface">
                {(
                  [
                    { id: "edit", label: "编辑" },
                    { id: "split", label: "分栏" },
                    { id: "preview", label: "预览" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setMode(item.id)}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium transition ${
                      mode === item.id
                        ? "bg-[var(--td-accent)] text-white"
                        : "text-[var(--td-text-muted)] hover:td-surface-hover hover:text-[var(--td-text-primary)]"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                data-testid="note-toggle-fullscreen-btn"
                title={isFullscreen ? "退出全屏" : "全屏展开"}
                aria-label={isFullscreen ? "退出全屏" : "全屏展开"}
                onClick={() => setIsFullscreen((prev) => !prev)}
                className="w-7 h-7 rounded-lg inline-flex items-center justify-center hover:td-surface-hover text-[var(--td-text-muted)] hover:text-[var(--td-text-primary)]"
              >
                {isFullscreen ? (
                  <Shrink className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                aria-label="关闭编辑弹窗"
                onClick={requestClose}
                className="w-7 h-7 rounded-lg hover:td-surface-hover text-sm"
              >
                ×
              </button>
            </div>
          </div>

          {errorMsg && (
            <div className="mx-4 mt-2 px-2.5 py-1.5 rounded-lg bg-rose-500/15 text-rose-700 text-[11px] shrink-0">
              {errorMsg}
            </div>
          )}

          {confirmDiscard && (
            <div className="mx-4 mt-2 px-3 py-2 rounded-lg border border-amber-500/40 bg-amber-500/10 flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0">
              <span>有未保存的改动，确定放弃并关闭吗？</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setConfirmDiscard(false)}
                  className="px-2 py-1 rounded-md td-surface border td-border-soft hover:td-surface-hover"
                >
                  继续编辑
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-2 py-1 rounded-md bg-rose-500 text-white hover:brightness-110"
                >
                  放弃改动
                </button>
              </div>
            </div>
          )}

          {/* 标题与标签 */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 px-4 pt-3 shrink-0">
            <input
              type="text"
              value={draft.title}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
              placeholder="随笔标题"
              className="sm:col-span-2 rounded-lg px-2.5 py-1.5 border td-border-soft td-input-surface text-slate-900 font-medium outline-none focus:ring-1 focus:ring-[var(--td-accent)]"
            />
            <input
              type="text"
              value={draft.tagsText}
              onChange={(e) => setDraft({ ...draft, tagsText: e.target.value })}
              placeholder="标签（逗号分隔，例如：运维, 备忘）"
              className="rounded-lg px-2.5 py-1.5 border td-border-soft td-input-surface text-slate-900 outline-none focus:ring-1 focus:ring-[var(--td-accent)]"
            />
          </div>

          {/* 工具栏 */}
          <div className="relative flex items-center justify-between gap-2 px-4 pt-2.5 pb-2 border-b td-border-subtle shrink-0">
            <div className="flex items-center gap-1 overflow-x-auto whitespace-nowrap">
              {TOOLBAR_BUTTONS.map((btn) => (
                <button
                  key={btn.id}
                  type="button"
                  title={btn.title}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void runToolbarAction(btn.id)}
                  className="px-2 py-1 rounded-md text-[11px] td-surface-item border td-border-soft hover:td-surface-hover transition shrink-0"
                >
                  {btn.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              title="Markdown 语法速查"
              aria-label="语法速查"
              onClick={() => setShowCheat((prev) => !prev)}
              className={`w-6 h-6 rounded-md text-xs font-semibold border shrink-0 transition ${
                showCheat
                  ? "bg-[var(--td-accent)] text-white border-transparent"
                  : "td-surface-item td-border-soft hover:td-surface-hover"
              }`}
            >
              ?
            </button>

            {showCheat && (
              <div
                data-testid="note-syntax-cheat"
                className="absolute right-4 top-full mt-1 z-30 w-64 rounded-xl border td-border-soft td-modal-surface shadow-xl p-2 space-y-1 text-[11px]"
              >
                <div className="px-1.5 pb-1 border-b td-border-subtle text-[var(--td-text-muted)]">
                  点击插入 · 输入 / 呼出块菜单
                </div>
                {SYNTAX_CHEAT_ITEMS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => void runToolbarAction(item.templateId)}
                    className="w-full flex items-center justify-between gap-2 px-1.5 py-1 rounded-lg hover:td-surface-hover text-left"
                  >
                    <span className="font-medium">{item.label}</span>
                    <span className="font-mono text-[10px] text-[var(--td-text-muted)]">
                      {item.shortcut ? `${item.syntax} · ${item.shortcut}` : item.syntax}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* 主编辑区 / 实时预览区 */}
          <div
            className={`relative flex-1 min-h-[280px] overflow-hidden grid ${
              mode === "split"
                ? "grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x td-border-subtle"
                : "grid-cols-1"
            }`}
          >
            {slashState && mode !== "preview" && (
              <NoteSlashMenu
                items={slashItems}
                activeIndex={slashIndex}
                query={slashState.query}
                onHover={setSlashIndex}
                onSelect={insertSlashTemplate}
              />
            )}

            {mode !== "preview" && (
              <div className="flex flex-col p-3 min-h-0">
                <textarea
                  ref={textareaRef}
                  value={draft.body}
                  onChange={handleTextareaChange}
                  onKeyDown={handleTextareaKeyDown}
                  placeholder="支持 Markdown 正文；输入 / 呼出快捷块，回车自动续行..."
                  className="w-full flex-1 min-h-[220px] resize-none rounded-xl p-3 border td-border-soft td-input-surface text-slate-900 font-mono text-xs leading-relaxed outline-none focus:ring-1 focus:ring-[var(--td-accent)]"
                />
              </div>
            )}

            {mode !== "edit" && (
              <div className="p-4 overflow-y-auto min-h-0 td-surface">
                {draft.body.trim() ? (
                  <AiMarkdown
                    content={draft.body}
                    onToggleTask={(idx, checked) => {
                      setDraft((prev) => ({
                        ...prev,
                        body: toggleMarkdownTaskByIndex(prev.body, idx, checked),
                      }));
                    }}
                  />
                ) : (
                  <div className="py-10 text-center text-xs text-[var(--td-text-muted)]">
                    预览区：开始输入 Markdown 即可实时查看效果
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 底部操作栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-t td-border-subtle td-surface-item shrink-0">
            <div className="flex flex-wrap items-center gap-2">
              {!draft.isNew && (
                <button
                  type="button"
                  onClick={() => onDelete(draft.id)}
                  className="px-2.5 py-1.5 rounded-lg border border-rose-500/40 text-rose-600 hover:bg-rose-500/10 transition"
                >
                  删除
                </button>
              )}
              <button
                type="button"
                onClick={() => void onPin(draft)}
                className="px-2.5 py-1.5 rounded-lg border td-border-soft td-surface hover:td-surface-hover transition"
              >
                {isPinned ? "已钉选" : "钉选到便签"}
              </button>
              <span className="hidden sm:inline text-[11px] text-[var(--td-text-muted)]">
                Ctrl+S 保存 · Ctrl+Enter 保存并关闭 · Esc 关闭
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setDraft(savedSnapshot);
                  setConfirmDiscard(false);
                }}
                disabled={!isDirty}
                className="px-2.5 py-1.5 rounded-lg td-surface-hover disabled:opacity-40"
              >
                重置
              </button>
              <button
                type="button"
                onClick={requestClose}
                className="px-2.5 py-1.5 rounded-lg td-surface-hover"
              >
                取消
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave(true)}
                className="px-3.5 py-1.5 rounded-lg bg-[var(--td-accent)] text-white font-medium hover:brightness-110 active:scale-[0.98] transition disabled:opacity-60"
              >
                {saving ? "保存中..." : "保存随笔"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
