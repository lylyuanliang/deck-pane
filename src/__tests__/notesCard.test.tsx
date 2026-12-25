// NotesCard 双视图、5 秒撤回删除、任务清单回写与三模编辑弹窗交互测试
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardInstance } from "../shared/types";

const mocks = vi.hoisted(() => ({
  listNotes: vi.fn(),
  searchNotes: vi.fn(),
  readNote: vi.fn(),
  saveNote: vi.fn(),
  deleteNote: vi.fn(),
  listenEvent: vi.fn(),
}));

vi.mock("../shared/ipc", () => ({
  listNotes: mocks.listNotes,
  searchNotes: mocks.searchNotes,
  readNote: mocks.readNote,
  saveNote: mocks.saveNote,
  deleteNote: mocks.deleteNote,
  listenEvent: mocks.listenEvent,
}));

vi.mock("../components/CardShell", () => ({
  CardShell: ({
    card,
    extraHeaderActions,
    children,
  }: {
    card: CardInstance;
    extraHeaderActions?: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <section data-testid="card-shell">
      <header>
        <span>{card.title}</span>
        {extraHeaderActions}
      </header>
      {children}
    </section>
  ),
}));

vi.mock("../components/ModalPortal", () => ({
  ModalPortal: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { NotesCard } from "../components/NotesCard";

function makeCard(overrides?: Partial<CardInstance>): CardInstance {
  return {
    id: "starter-notes",
    kind: "notes",
    title: "随笔速记",
    items: [],
    hidden: false,
    pinnedInDrawer: true,
    desktopLayout: { xPct: 0.5, yPct: 0.1, width: 320, height: 360 },
    drawerOrder: 1,
    ...overrides,
  };
}

describe("NotesCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listenEvent.mockResolvedValue(() => {});
    mocks.listNotes.mockResolvedValue([
      {
        id: "n1",
        title: "发版清单",
        tags: ["运维"],
        preview: "- [ ] 检查热区\n- [x] 通过测试",
        fileName: "n1.md",
      },
      {
        id: "n2",
        title: "这是一条随笔",
        tags: ["灵感"],
        preview: "- 这是一条随笔",
        fileName: "n2.md",
      },
    ]);
    mocks.searchNotes.mockResolvedValue([]);
    mocks.readNote.mockImplementation(async (id: string) =>
      id === "n1"
        ? {
            id: "n1",
            title: "发版清单",
            tags: ["运维"],
            body: "- [ ] 检查热区\n- [x] 通过测试",
          }
        : {
            id: "n2",
            title: "这是一条随笔",
            tags: ["灵感"],
            body: "- 这是一条随笔",
          },
    );
    mocks.saveNote.mockResolvedValue({
      id: "n1",
      title: "发版清单",
      tags: ["运维"],
      preview: "",
      fileName: "n1.md",
    });
    mocks.deleteNote.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("列表视图去重复标题、支持标签筛选与悬停钉选", async () => {
    const onUpdateCard = vi.fn();
    render(
      <NotesCard
        card={makeCard()}
        layoutLocked={false}
        onUpdateCard={onUpdateCard}
        onUpdateLayout={vi.fn()}
        onDeleteCard={vi.fn()}
      />,
    );

    expect(await screen.findByText("发版清单")).toBeInTheDocument();
    // 单行随笔不再重复显示「- 这是一条随笔」
    expect(screen.getByText("这是一条随笔")).toBeInTheDocument();
    expect(screen.queryByText("- 这是一条随笔")).toBeNull();

    // 标签筛选
    fireEvent.click(screen.getByRole("button", { name: "#灵感" }));
    expect(screen.queryByText("发版清单")).toBeNull();
    expect(screen.getByText("这是一条随笔")).toBeInTheDocument();

    // 钉选写回每卡独立的 notesConfig
    fireEvent.click(screen.getByRole("button", { name: "钉选" }));
    expect(onUpdateCard).toHaveBeenCalledWith(
      expect.objectContaining({
        notesConfig: { viewMode: "pinned", pinnedNoteId: "n2" },
      }),
    );
  });

  it("删除后先隐藏 5 秒支持撤回，到期才真正调用 deleteNote", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(
      <NotesCard
        card={makeCard()}
        layoutLocked={false}
        onUpdateCard={vi.fn()}
        onUpdateLayout={vi.fn()}
        onDeleteCard={vi.fn()}
      />,
    );

    await screen.findByText("发版清单");
    const deleteButtons = screen.getAllByRole("button", { name: "删除" });
    fireEvent.click(deleteButtons[0]);

    expect(screen.queryByText("发版清单")).toBeNull();
    expect(screen.getByTestId("notes-undo-banner")).toBeInTheDocument();
    expect(mocks.deleteNote).not.toHaveBeenCalled();

    // 撤回恢复，不触发后端删除
    fireEvent.click(screen.getByRole("button", { name: "撤回" }));
    expect(screen.getByText("发版清单")).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    expect(mocks.deleteNote).not.toHaveBeenCalled();

    // 再次删除且不撤回，5 秒后正式删除
    const deleteAgain = screen.getAllByRole("button", { name: "删除" });
    fireEvent.click(deleteAgain[0]);
    await act(async () => {
      vi.advanceTimersByTime(5100);
    });
    expect(mocks.deleteNote).toHaveBeenCalledWith("n1");
  });

  it("钉选便签视图渲染 Markdown 并支持勾选任务清单回写原文", async () => {
    render(
      <NotesCard
        card={makeCard({
          notesConfig: { viewMode: "pinned", pinnedNoteId: "n1" },
        })}
        layoutLocked={false}
        onUpdateCard={vi.fn()}
        onUpdateLayout={vi.fn()}
        onDeleteCard={vi.fn()}
      />,
    );

    expect(await screen.findByTestId("pinned-note-view")).toBeInTheDocument();
    const checkboxes = await screen.findAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]).not.toBeChecked();

    fireEvent.click(checkboxes[0]);
    expect(mocks.saveNote).toHaveBeenCalledWith(
      "n1",
      "发版清单",
      ["运维"],
      "- [x] 检查热区\n- [x] 通过测试",
    );
  });

  it("编辑弹窗支持斜杠菜单、三模切换与未保存关闭确认", async () => {
    render(
      <NotesCard
        card={makeCard()}
        layoutLocked={false}
        onUpdateCard={vi.fn()}
        onUpdateLayout={vi.fn()}
        onDeleteCard={vi.fn()}
      />,
    );

    await screen.findByText("发版清单");
    fireEvent.click(screen.getByTitle("新建长篇随笔"));
    expect(screen.getByText("新建 Markdown 随笔")).toBeInTheDocument();

    const textarea = screen.getByPlaceholderText(/支持 Markdown 正文/);
    fireEvent.change(textarea, {
      target: { value: "/to", selectionStart: 3, selectionEnd: 3 },
    });
    expect(screen.getByTestId("note-slash-menu")).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect((textarea as HTMLTextAreaElement).value).toBe("- [ ] ");

    // 切换预览模式
    fireEvent.click(screen.getByRole("button", { name: "预览" }));
    expect(screen.queryByPlaceholderText(/支持 Markdown 正文/)).toBeNull();

    // 未保存改动时 Esc 弹出内联放弃确认
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByText("有未保存的改动，确定放弃并关闭吗？")).toBeInTheDocument();

    // 切换全屏模式
    const fsBtn = screen.getByTestId("note-toggle-fullscreen-btn");
    fireEvent.click(fsBtn);
    expect(screen.getByRole("dialog").className).toContain("w-[96vw]");
    fireEvent.click(fsBtn);
    expect(screen.getByRole("dialog").className).toContain("max-w-4xl");
  });

  it("钉选便签视图点击全屏阅读直接以全屏预览模式打开", async () => {
    render(
      <NotesCard
        card={makeCard({
          notesConfig: { viewMode: "pinned", pinnedNoteId: "n1" },
        })}
        layoutLocked={false}
        onUpdateCard={vi.fn()}
        onUpdateLayout={vi.fn()}
        onDeleteCard={vi.fn()}
      />,
    );

    await screen.findByTestId("pinned-note-view");
    fireEvent.click(screen.getByRole("button", { name: "全屏阅读" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toContain("w-[96vw]");
    expect(screen.queryByPlaceholderText(/支持 Markdown 正文/)).toBeNull();
  });

  it("斜杠菜单按方向键切换时自动滚动高亮项到可见区", async () => {
    const scrollSpy = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollSpy;
    try {
      render(
        <NotesCard
          card={makeCard()}
          layoutLocked={false}
          onUpdateCard={vi.fn()}
          onUpdateLayout={vi.fn()}
          onDeleteCard={vi.fn()}
        />,
      );

      await screen.findByText("发版清单");
      fireEvent.click(screen.getByTitle("新建长篇随笔"));
      const textarea = screen.getByPlaceholderText(/支持 Markdown 正文/);
      fireEvent.change(textarea, {
        target: { value: "/", selectionStart: 1, selectionEnd: 1 },
      });
      expect(screen.getByTestId("note-slash-menu")).toBeInTheDocument();
      fireEvent.keyDown(textarea, { key: "ArrowDown" });
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });
});
