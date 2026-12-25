// Markdown 随笔卡片：列表视图与每卡独立「钉选便签」双视图、删除 5 秒撤回、双态实时同步与三模编辑弹窗
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { Maximize2, PenLine } from "lucide-react";
import { deleteNote, listNotes, listenEvent, readNote, saveNote, searchNotes } from "../shared/ipc";
import type { NoteDetail, NoteMeta } from "../shared/ipc";
import { METRO_TONE_RGB } from "../shared/metroTileStyle";
import {
  formatRelativeTime,
  parseQuickNoteInput,
  stripMarkdownPreview,
  toggleMarkdownTaskByIndex,
} from "../shared/noteMarkdownHelpers";
import type { CardInstance, DesktopRect, NotesCardConfig } from "../shared/types";
import { CardShell } from "./CardShell";
import { NoteEditorModal } from "./NoteEditorModal";
import type { EditingNoteDraft, EditorMode } from "./NoteEditorModal";
import { PinnedNoteView } from "./PinnedNoteView";

const UNDO_TIMEOUT_MS = 5000;

interface Props {
  card: CardInstance;
  layoutLocked: boolean;
  variant?: "desktop" | "drawer";
  drawerAxis?: "vertical" | "horizontal";
  onMoveInDrawer?: (direction: -1 | 1) => void;
  onModalOpenChange?: (open: boolean) => void;
  onUpdateCard: (next: CardInstance) => void;
  onUpdateLayout: (cardId: string, layout: DesktopRect, persist: boolean) => void;
  onDeleteCard: (cardId: string) => void;
}

interface PendingDeleteEntry {
  meta: NoteMeta;
  timer: number;
}

/** Markdown 随笔卡片组件 */
export function NotesCard({
  card,
  layoutLocked,
  variant = "desktop",
  drawerAxis = "vertical",
  onMoveInDrawer,
  onModalOpenChange,
  onUpdateCard,
  onUpdateLayout,
  onDeleteCard,
}: Props) {
  const [notes, setNotes] = useState<NoteMeta[]>([]);
  const [quickText, setQuickText] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedTag, setSelectedTag] = useState<string>("全部");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loadingNoteId, setLoadingNoteId] = useState<string | null>(null);
  const [pinnedDetail, setPinnedDetail] = useState<NoteDetail | null>(null);
  const [pinnedLoading, setPinnedLoading] = useState(false);
  const [undoBanner, setUndoBanner] = useState<{ id: string; title: string } | null>(null);
  const [editingNote, setEditingNote] = useState<EditingNoteDraft | null>(null);
  const [editorOpts, setEditorOpts] = useState<{ mode: EditorMode; fullscreen: boolean }>({
    mode: "split",
    fullscreen: false,
  });

  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const pendingDeletesRef = useRef<Map<string, PendingDeleteEntry>>(new Map());
  const viewMode = card.notesConfig?.viewMode ?? "list";
  const pinnedNoteId = card.notesConfig?.pinnedNoteId ?? "";

  const updateNotesConfig = useCallback(
    (patch: Partial<NotesCardConfig>) => {
      onUpdateCard({
        ...card,
        notesConfig: {
          ...card.notesConfig,
          ...patch,
        },
      });
    },
    [card, onUpdateCard],
  );

  const refreshNotes = useCallback(async (query: string) => {
    try {
      const trimmed = query.trim();
      const result = trimmed ? await searchNotes(trimmed) : await listNotes();
      const list = Array.isArray(result) ? result : [];
      // 过滤掉仍在 5 秒撤回窗口内的随笔，避免焦点/事件刷新导致条目短暂闪回
      const pendingIds = pendingDeletesRef.current;
      setNotes(list.filter((item) => !pendingIds.has(item.id)));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "加载随笔列表失败");
    }
  }, []);

  const loadPinnedDetail = useCallback(async (targetId: string) => {
    if (!targetId || pendingDeletesRef.current.has(targetId)) {
      setPinnedDetail(null);
      return;
    }
    setPinnedLoading(true);
    try {
      const detail = await readNote(targetId);
      if (!pendingDeletesRef.current.has(targetId)) {
        setPinnedDetail(detail);
      }
    } catch {
      setPinnedDetail(null);
    } finally {
      setPinnedLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshNotes(searchQuery);
  }, [refreshNotes, searchQuery]);

  useEffect(() => {
    if (viewMode === "pinned") {
      void loadPinnedDetail(pinnedNoteId);
    }
  }, [loadPinnedDetail, pinnedNoteId, viewMode]);

  // 订阅跨窗口随笔更新、抽屉唤醒与焦点切回事件，确保桌面态与滑入态数据始终一致
  useEffect(() => {
    let active = true;
    const syncLatest = () => {
      if (!active) {
        return;
      }
      void refreshNotes(searchQueryRef.current);
      if (viewMode === "pinned" && pinnedNoteId) {
        void loadPinnedDetail(pinnedNoteId);
      }
    };
    const handleVisibility = () => {
      if (active && !document.hidden) {
        syncLatest();
      }
    };
    window.addEventListener("focus", syncLatest);
    document.addEventListener("visibilitychange", handleVisibility);

    const cleanups: Array<() => void> = [];
    const bind = (fn: () => Promise<(() => void) | void> | undefined) => {
      try {
        const res = fn();
        if (res && typeof res.then === "function") {
          void res.then((unsub) => {
            if (typeof unsub === "function") {
              if (active) {
                cleanups.push(unsub);
              } else {
                unsub();
              }
            }
          });
        }
      } catch {
        // 忽略非 Tauri 测试环境监听降级异常
      }
    };

    bind(() => listenEvent("state:notes-updated", syncLatest));
    bind(() => listenEvent("drawer:shown", syncLatest));
    bind(() => listenEvent("dual-mode:foreground-changed", syncLatest));

    return () => {
      active = false;
      window.removeEventListener("focus", syncLatest);
      document.removeEventListener("visibilitychange", handleVisibility);
      cleanups.forEach((unsub) => unsub());
    };
  }, [loadPinnedDetail, pinnedNoteId, refreshNotes, viewMode]);

  // 卸载或关闭窗口前立即冲刷未到期的延迟删除，避免丢失真实删除操作
  const commitDelete = useCallback(async (id: string) => {
    const entry = pendingDeletesRef.current.get(id);
    if (!entry) {
      return;
    }
    window.clearTimeout(entry.timer);
    pendingDeletesRef.current.delete(id);
    setUndoBanner((prev) => (prev?.id === id ? null : prev));
    try {
      await deleteNote(id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "删除随笔失败");
      setNotes((prev) => (prev.some((n) => n.id === id) ? prev : [entry.meta, ...prev]));
    }
  }, []);

  useEffect(() => {
    const flushAll = () => {
      const ids = Array.from(pendingDeletesRef.current.keys());
      ids.forEach((id) => {
        const entry = pendingDeletesRef.current.get(id);
        if (entry) {
          window.clearTimeout(entry.timer);
          pendingDeletesRef.current.delete(id);
          void deleteNote(id);
        }
      });
    };
    window.addEventListener("beforeunload", flushAll);
    return () => {
      window.removeEventListener("beforeunload", flushAll);
      flushAll();
    };
  }, []);

  useEffect(() => {
    onModalOpenChange?.(editingNote !== null);
  }, [editingNote, onModalOpenChange]);

  const scheduleDelete = useCallback(
    (id: string) => {
      const target = notesRef.current.find((n) => n.id === id);
      if (!target || pendingDeletesRef.current.has(id)) {
        return;
      }
      const timer = window.setTimeout(() => {
        void commitDelete(id);
      }, UNDO_TIMEOUT_MS);
      pendingDeletesRef.current.set(id, { meta: target, timer });
      setNotes((prev) => prev.filter((n) => n.id !== id));
      if (pinnedDetail?.id === id) {
        setPinnedDetail(null);
      }
      if (editingNote?.id === id) {
        setEditingNote(null);
      }
      setUndoBanner({ id, title: target.title });
    },
    [commitDelete, editingNote?.id, pinnedDetail?.id],
  );

  const handleUndoDelete = useCallback(() => {
    if (!undoBanner) {
      return;
    }
    const entry = pendingDeletesRef.current.get(undoBanner.id);
    if (!entry) {
      setUndoBanner(null);
      return;
    }
    window.clearTimeout(entry.timer);
    pendingDeletesRef.current.delete(undoBanner.id);
    setNotes((prev) => (prev.some((n) => n.id === entry.meta.id) ? prev : [entry.meta, ...prev]));
    setUndoBanner(null);
    if (viewMode === "pinned" && pinnedNoteId === entry.meta.id) {
      void loadPinnedDetail(entry.meta.id);
    }
  }, [loadPinnedDetail, pinnedNoteId, undoBanner, viewMode]);

  const allTags = useMemo(() => {
    const tagSet = new Set<string>(["全部"]);
    notes.forEach((n) => n.tags.forEach((t) => tagSet.add(t)));
    return Array.from(tagSet);
  }, [notes]);

  const visibleNotes = useMemo(() => {
    if (selectedTag === "全部") {
      return notes;
    }
    return notes.filter((n) => n.tags.includes(selectedTag));
  }, [notes, selectedTag]);

  const handleQuickCreate = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter") {
      return;
    }
    const raw = quickText.trim();
    if (!raw) {
      return;
    }
    setErrorMsg(null);
    const parsed = parseQuickNoteInput(raw);
    const id = `note-${Date.now()}`;
    try {
      await saveNote(id, parsed.title, parsed.tags, parsed.body);
      setQuickText("");
      await refreshNotes(searchQuery);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "保存随笔失败");
    }
  };

  const handleOpenNote = async (note: NoteMeta) => {
    setErrorMsg(null);
    setLoadingNoteId(note.id);
    try {
      const detail = await readNote(note.id);
      setEditorOpts({ mode: "split", fullscreen: false });
      setEditingNote({
        id: detail.id || note.id,
        title: detail.title || note.title,
        tagsText: detail.tags.join(", "),
        body: detail.body,
        isNew: false,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "读取随笔完整内容失败");
    } finally {
      setLoadingNoteId(null);
    }
  };

  const handleCopyNote = async (note: NoteMeta) => {
    try {
      const detail = await readNote(note.id);
      await navigator.clipboard?.writeText(detail.body);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "复制随笔失败");
    }
  };

  const handleSaveDraft = async (
    draft: EditingNoteDraft,
    closeAfterSave: boolean,
  ): Promise<boolean> => {
    setErrorMsg(null);
    const tags = draft.tagsText
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const title = draft.title.trim() || "未命名随笔";
    try {
      await saveNote(draft.id, title, tags, draft.body);
      if (closeAfterSave) {
        setEditingNote(null);
      }
      await refreshNotes(searchQuery);
      if (viewMode === "pinned" && pinnedNoteId === draft.id) {
        setPinnedDetail({ id: draft.id, title, tags, body: draft.body });
      }
      return true;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "保存随笔失败");
      return false;
    }
  };

  const handlePinDraft = async (draft: EditingNoteDraft) => {
    const ok = await handleSaveDraft(draft, false);
    if (ok) {
      updateNotesConfig({ viewMode: "pinned", pinnedNoteId: draft.id });
    }
  };

  const handleTogglePinnedTask = async (taskIndex: number, checked: boolean) => {
    if (!pinnedDetail) {
      return;
    }
    const previous = pinnedDetail;
    const nextBody = toggleMarkdownTaskByIndex(pinnedDetail.body, taskIndex, checked);
    if (nextBody === pinnedDetail.body) {
      return;
    }
    setPinnedDetail({ ...pinnedDetail, body: nextBody });
    try {
      await saveNote(pinnedDetail.id, pinnedDetail.title, pinnedDetail.tags, nextBody);
      await refreshNotes(searchQuery);
    } catch (err) {
      setPinnedDetail(previous);
      setErrorMsg(err instanceof Error ? err.message : "更新待办状态失败");
    }
  };

  const pinnedMeta = useMemo(
    () => notes.find((n) => n.id === pinnedNoteId) ?? null,
    [notes, pinnedNoteId],
  );

  const handleOpenNewNote = useCallback((fullscreen = false) => {
    setErrorMsg(null);
    setEditorOpts({ mode: "split", fullscreen });
    setEditingNote({
      id: `note-${Date.now()}`,
      title: "",
      tagsText: "",
      body: "",
      isNew: true,
    });
  }, []);

  const handleOpenFullscreenFromList = useCallback(async () => {
    setErrorMsg(null);
    const targetId = notesRef.current[0]?.id;
    if (targetId) {
      try {
        const detail = await readNote(targetId);
        setEditorOpts({ mode: "split", fullscreen: true });
        setEditingNote({
          id: detail.id || targetId,
          title: detail.title,
          tagsText: detail.tags.join(", "),
          body: detail.body,
          isNew: false,
        });
        return;
      } catch {
        // 读取失败则回退到新建全屏草稿
      }
    }
    handleOpenNewNote(true);
  }, [handleOpenNewNote]);

  return (
    <>
      <CardShell
        card={card}
        layoutLocked={layoutLocked}
        variant={variant}
        drawerAxis={drawerAxis}
        onMoveInDrawer={onMoveInDrawer}
        onUpdateCard={onUpdateCard}
        onUpdateLayout={onUpdateLayout}
        onDeleteCard={onDeleteCard}
      >
        <div className="space-y-2">
          {errorMsg && (
            <div className="px-2 py-1 rounded-lg bg-rose-500/15 text-rose-700 text-[0.625rem]">
              {errorMsg}
            </div>
          )}

          {viewMode === "pinned" ? (
            <PinnedNoteView
              notes={notes}
              pinnedNote={pinnedDetail}
              pinnedMeta={pinnedMeta}
              loading={pinnedLoading}
              onSelectPinned={(id) => updateNotesConfig({ viewMode: "pinned", pinnedNoteId: id })}
              onEdit={(detail) => {
                setErrorMsg(null);
                setEditorOpts({ mode: "split", fullscreen: false });
                setEditingNote({
                  id: detail.id,
                  title: detail.title,
                  tagsText: detail.tags.join(", "),
                  body: detail.body,
                  isNew: false,
                });
              }}
              onNewNote={() => handleOpenNewNote(false)}
              onOpenFullscreen={(detail) => {
                setErrorMsg(null);
                setEditorOpts({ mode: "preview", fullscreen: true });
                setEditingNote({
                  id: detail.id,
                  title: detail.title,
                  tagsText: detail.tags.join(", "),
                  body: detail.body,
                  isNew: false,
                });
              }}
              onBackToList={() => updateNotesConfig({ viewMode: "list" })}
              onToggleTask={(idx, checked) => void handleTogglePinnedTask(idx, checked)}
            />
          ) : (
            <>
              {/* 列表视图业务工具栏（独立于 CardShell 外壳折叠/更多按钮） */}
              <div className="flex items-center justify-between gap-2 pb-1 border-b td-border-subtle">
                <span className="text-[11px] text-[var(--td-text-muted)]">
                  {notes.length} 条随笔
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    title="切换到便签视图"
                    onClick={() => {
                      const nextId = pinnedNoteId || notes[0]?.id || "";
                      updateNotesConfig({ viewMode: "pinned", pinnedNoteId: nextId });
                    }}
                    className="h-6 px-2 rounded-md text-[11px] border td-border-soft td-surface-item hover:td-surface-hover text-[var(--td-text-primary)]"
                  >
                    便签
                  </button>
                  <button
                    type="button"
                    title="全屏编辑随笔"
                    aria-label="全屏编辑随笔"
                    onClick={() => void handleOpenFullscreenFromList()}
                    className="w-6 h-6 rounded-md inline-flex items-center justify-center border td-border-soft td-surface-item hover:td-surface-hover text-[var(--td-text-muted)] hover:text-[var(--td-text-primary)]"
                  >
                    <Maximize2 className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    title="新建长篇随笔"
                    aria-label="新建长篇随笔"
                    onClick={() => handleOpenNewNote(false)}
                    className="w-6 h-6 rounded-md inline-flex items-center justify-center border td-border-soft td-surface-item hover:td-surface-hover text-[var(--td-text-muted)] hover:text-[var(--td-text-primary)]"
                  >
                    <PenLine className="h-3 w-3" />
                  </button>
                </div>
              </div>
              <input
                type="text"
                value={quickText}
                onChange={(e) => setQuickText(e.target.value)}
                onKeyDown={handleQuickCreate}
                placeholder="快速记一条，按 Enter 保存（支持 #标签）..."
                className="w-full rounded-xl px-2.5 py-1.5 text-xs border td-border-soft td-input-surface text-slate-900 placeholder:text-slate-500 outline-none focus:ring-1 focus:ring-[var(--td-accent)]"
              />

              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索随笔..."
                className="w-full rounded-lg px-2 py-1 text-[0.6875rem] border td-border-soft td-surface-item text-slate-900 placeholder:text-slate-500 outline-none"
              />

              {allTags.length > 1 && (
                <div className="flex items-center gap-1 overflow-x-auto whitespace-nowrap pb-0.5">
                  {allTags.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => setSelectedTag(tag)}
                      className={`px-2 py-0.5 rounded-full text-[10px] shrink-0 transition ${
                        selectedTag === tag
                          ? "bg-[var(--td-accent)] text-white"
                          : "td-surface-item border td-border-soft text-[var(--td-text-muted)] hover:text-[var(--td-text-primary)]"
                      }`}
                    >
                      {tag === "全部" ? "全部" : `#${tag}`}
                    </button>
                  ))}
                </div>
              )}

              {visibleNotes.length === 0 ? (
                <div className="py-6 text-center text-[0.6875rem] text-[var(--td-text-muted)]">
                  暂无匹配随笔
                </div>
              ) : (
                <div className="space-y-1.5">
                  {visibleNotes.map((note) => {
                    const summary = stripMarkdownPreview(note.preview, note.title);
                    const timeText = formatRelativeTime(note.updatedAt);
                    const isPinnedItem = note.id === pinnedNoteId;
                    return (
                      <div
                        key={note.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => void handleOpenNote(note)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            void handleOpenNote(note);
                          }
                        }}
                        style={{ "--tile-rgb": METRO_TONE_RGB.note } as CSSProperties}
                        className={`group w-full text-left flex items-start gap-2 rounded-xl px-2.5 py-2 td-surface-row td-card-item td-row-pressable cursor-pointer ${
                          loadingNoteId === note.id ? "opacity-60" : ""
                        }`}
                      >
                        <span className="w-1 h-7 rounded-full bg-violet-500 shrink-0 mt-0.5" />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center justify-between gap-1.5">
                            <div className="text-xs font-medium truncate text-[var(--td-text-primary)]">
                              {isPinnedItem ? `已钉选 · ${note.title}` : note.title}
                            </div>
                            <div className="flex items-center gap-0.5 shrink-0 opacity-75 sm:opacity-0 sm:group-hover:opacity-100 transition">
                              <button
                                type="button"
                                title="钉选到便签视图"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  updateNotesConfig({ viewMode: "pinned", pinnedNoteId: note.id });
                                }}
                                className="px-1 py-0.5 rounded text-[10px] hover:td-surface-hover text-[var(--td-text-primary)]"
                              >
                                钉选
                              </button>
                              <button
                                type="button"
                                title="复制 Markdown 原文"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleCopyNote(note);
                                }}
                                className="px-1 py-0.5 rounded text-[10px] hover:td-surface-hover text-[var(--td-text-primary)]"
                              >
                                复制
                              </button>
                              <button
                                type="button"
                                title="删除随笔"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  scheduleDelete(note.id);
                                }}
                                className="px-1 py-0.5 rounded text-[10px] hover:bg-rose-500/15 text-rose-600"
                              >
                                删除
                              </button>
                            </div>
                          </div>

                          {summary && (
                            <div className="text-[10px] truncate text-[var(--td-text-muted)]">
                              {summary}
                            </div>
                          )}

                          {(note.tags.length > 0 || timeText) && (
                            <div className="flex flex-wrap items-center justify-between gap-1 pt-0.5">
                              <div className="flex flex-wrap items-center gap-1">
                                {note.tags.map((tag) => (
                                  <span
                                    key={tag}
                                    className="px-1 py-px rounded td-surface-item border td-border-soft text-[10px] text-[var(--td-text-muted)]"
                                  >
                                    #{tag}
                                  </span>
                                ))}
                              </div>
                              {timeText && (
                                <span className="text-[10px] text-[var(--td-text-muted)]">
                                  {timeText}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {undoBanner && (
            <div
              data-testid="notes-undo-banner"
              className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl border td-border-soft td-surface-item text-[11px]"
            >
              <span className="truncate text-[var(--td-text-muted)]">
                已删除「{undoBanner.title}」
              </span>
              <button
                type="button"
                onClick={handleUndoDelete}
                className="px-2 py-0.5 rounded-md bg-[var(--td-accent)] text-white font-medium shrink-0 hover:brightness-110"
              >
                撤回
              </button>
            </div>
          )}
        </div>
      </CardShell>

      {editingNote && (
        <NoteEditorModal
          initial={editingNote}
          initialMode={editorOpts.mode}
          initialFullscreen={editorOpts.fullscreen}
          isPinned={editingNote.id === pinnedNoteId}
          errorMsg={errorMsg}
          onClose={() => setEditingNote(null)}
          onSave={handleSaveDraft}
          onDelete={scheduleDelete}
          onPin={handlePinDraft}
        />
      )}
    </>
  );
}
