// 主题化右键菜单内联输入表单：用于「新建自定义文件…」等就地命名提交场景
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { ContextMenuInputPrompt } from "../shared/nativeContextMenu";

export interface DeckContextInputFormProps {
  prompt: ContextMenuInputPrompt;
  onCancel: () => void;
  onSuccess: (feedbackText?: string) => void;
}

/** 菜单内联命名表单（与重命名态保持一致的交互与视觉 tokens） */
export function DeckContextInputForm({
  prompt,
  onCancel,
  onSuccess,
}: DeckContextInputFormProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useState(prompt.initialValue ?? "");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) {
      return;
    }
    input.focus();
    input.select();
  }, []);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    const validationErr = prompt.validate?.(draft) ?? null;
    if (validationErr) {
      setError(validationErr);
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const result = await prompt.onSubmit(draft);
      const feedback = typeof result === "string" ? result : undefined;
      onSuccess(feedback);
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : typeof err === "string" && err.trim()
            ? err
            : "提交失败";
      setError(message);
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="td-context-menu-divider" />
      <form
        data-testid="deck-context-menu-input-form"
        onSubmit={(event) => void handleSubmit(event)}
        className="px-2 py-2 space-y-2"
      >
        <div className="flex items-center justify-between text-[0.6875rem]">
          <span className="font-medium text-[var(--td-text-primary)]">
            {prompt.title}
          </span>
        </div>
        <input
          ref={inputRef}
          type="text"
          data-testid="deck-context-menu-input"
          value={draft}
          disabled={submitting}
          onChange={(event) => {
            setDraft(event.target.value);
            if (error) {
              setError(null);
            }
          }}
          placeholder={prompt.placeholder ?? "请输入名称"}
          className="w-full rounded-xl px-2.5 py-1.5 text-xs border td-border-soft td-input-surface text-[var(--td-text-primary)] placeholder:text-[var(--td-text-muted)] caret-[var(--td-accent)] select-text selection:bg-[var(--td-accent)]/30 selection:text-[var(--td-text-primary)] outline-none focus:ring-2 focus:ring-[var(--td-accent)]"
        />
        {error && (
          <div
            data-testid="deck-context-menu-input-error"
            className="text-[0.625rem] text-rose-500 leading-snug"
          >
            {error}
          </div>
        )}
        <div className="flex items-center justify-end gap-1.5 pt-0.5">
          <button
            type="button"
            data-testid="deck-context-menu-input-cancel"
            disabled={submitting}
            onClick={onCancel}
            className="px-2.5 py-1 rounded-lg text-[0.6875rem] td-surface-hover text-[var(--td-text-secondary)] cursor-pointer"
          >
            取消
          </button>
          <button
            type="submit"
            data-testid="deck-context-menu-input-submit"
            disabled={submitting}
            className="px-3 py-1 rounded-lg text-[0.6875rem] font-medium bg-[var(--td-accent)] text-[var(--td-on-accent)] hover:brightness-110 disabled:opacity-60 cursor-pointer"
          >
            {submitting ? "创建中..." : (prompt.submitLabel ?? "确定")}
          </button>
        </div>
      </form>
    </>
  );
}
