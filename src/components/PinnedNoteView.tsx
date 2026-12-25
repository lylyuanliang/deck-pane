// 随笔速记「钉选便签」单条直显视图：直接渲染 Markdown 并支持勾选任务清单回写原文
import { Maximize2, PenLine } from "lucide-react";
import type { NoteDetail, NoteMeta } from "../shared/ipc";
import { formatRelativeTime } from "../shared/noteMarkdownHelpers";
import { AiMarkdown } from "./AiMarkdown";

interface Props {
  notes: NoteMeta[];
  pinnedNote: NoteDetail | null;
  pinnedMeta: NoteMeta | null;
  loading: boolean;
  onSelectPinned: (noteId: string) => void;
  onEdit: (note: NoteDetail) => void;
  onNewNote: () => void;
  onOpenFullscreen: (note: NoteDetail) => void;
  onBackToList: () => void;
  onToggleTask: (taskIndex: number, checked: boolean) => void;
}

/** 钉选单条 Markdown 便签视图 */
export function PinnedNoteView({
  notes,
  pinnedNote,
  pinnedMeta,
  loading,
  onSelectPinned,
  onEdit,
  onNewNote,
  onOpenFullscreen,
  onBackToList,
  onToggleTask,
}: Props) {
  if (loading && !pinnedNote) {
    return (
      <div className="py-6 text-center text-xs text-[var(--td-text-muted)]">
        正在加载便签...
      </div>
    );
  }

  if (!pinnedNote) {
    return (
      <div className="py-6 space-y-2.5 text-center text-xs text-[var(--td-text-muted)]">
        <div>当前没有已钉选的随笔</div>
        <div className="flex items-center justify-center gap-2">
          <button
            type="button"
            onClick={onBackToList}
            className="px-2.5 py-1 rounded-lg border td-border-soft td-surface-item text-[var(--td-text-primary)] hover:td-surface-hover"
          >
            返回列表
          </button>
          {notes.length > 0 && (
            <button
              type="button"
              onClick={() => onSelectPinned(notes[0].id)}
              className="px-2.5 py-1 rounded-lg bg-[var(--td-accent)] text-white hover:brightness-110"
            >
              钉选最新一条
            </button>
          )}
        </div>
      </div>
    );
  }

  const timeLabel = formatRelativeTime(pinnedMeta?.updatedAt);

  return (
    <div className="space-y-2.5 min-w-0" data-testid="pinned-note-view">
      {/* 便签标题与业务操作工具栏（与 CardShell 外壳按钮分层） */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b td-border-subtle">
        <div className="text-xs font-semibold truncate text-[var(--td-text-primary)]">
          {pinnedNote.title}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            title="返回列表视图"
            onClick={onBackToList}
            className="h-6 px-2 rounded-md text-[11px] border td-border-soft td-surface-item hover:td-surface-hover text-[var(--td-text-primary)] shrink-0"
          >
            列表
          </button>
          <button
            type="button"
            title="全屏阅读"
            aria-label="全屏阅读"
            onClick={() => onOpenFullscreen(pinnedNote)}
            className="w-6 h-6 rounded-md inline-flex items-center justify-center border td-border-soft td-surface-item hover:td-surface-hover text-[var(--td-text-muted)] hover:text-[var(--td-text-primary)]"
          >
            <Maximize2 className="h-3 w-3" />
          </button>
          <button
            type="button"
            title="编辑随笔"
            onClick={() => onEdit(pinnedNote)}
            className="h-6 px-2 rounded-md text-[11px] border td-border-soft td-surface-item hover:td-surface-hover shrink-0"
          >
            编辑
          </button>
          <button
            type="button"
            title="新建长篇随笔"
            aria-label="新建长篇随笔"
            onClick={onNewNote}
            className="w-6 h-6 rounded-md inline-flex items-center justify-center border td-border-soft td-surface-item hover:td-surface-hover text-[var(--td-text-muted)] hover:text-[var(--td-text-primary)]"
          >
            <PenLine className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Markdown 正文 */}
      <div className="min-w-0 max-h-[340px] overflow-y-auto pr-1">
        {pinnedNote.body.trim() ? (
          <AiMarkdown
            content={pinnedNote.body}
            className="text-xs"
            onToggleTask={onToggleTask}
          />
        ) : (
          <div className="py-4 text-center text-[11px] text-[var(--td-text-muted)]">
            （空内容，点击「编辑」开始编写）
          </div>
        )}
      </div>

      {/* 底栏：标签 + 时间 + 切换下拉 */}
      <div className="pt-2 border-t td-border-subtle flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-[var(--td-text-muted)]">
        <div className="flex flex-wrap items-center gap-1 min-w-0">
          {pinnedNote.tags.map((tag) => (
            <span
              key={tag}
              className="px-1.5 py-0.5 rounded border td-border-soft td-surface-item text-[10px]"
            >
              #{tag}
            </span>
          ))}
          {timeLabel && <span>{timeLabel}</span>}
        </div>

        {notes.length > 1 && (
          <select
            aria-label="切换钉选随笔"
            value={pinnedNote.id}
            onChange={(e) => onSelectPinned(e.target.value)}
            className="max-w-[130px] rounded-md px-1.5 py-0.5 text-[11px] border td-border-soft td-input-surface text-slate-900 outline-none"
          >
            {notes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.title}
              </option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}
