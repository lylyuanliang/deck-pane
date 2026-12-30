import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeckContextMenuHost } from "../components/DeckContextMenuHost";
import { resolveSubmenuCoords } from "../components/DeckContextSubmenu";
import {
  buildDesktopNewMenuAction,
  clearDesktopNewTemplatesCache,
} from "../shared/desktopNewMenu";
import {
  closeDeckContextMenu,
  openDeckContextMenu,
} from "../shared/nativeContextMenu";

const ipcMocks = vi.hoisted(() => ({
  listDesktopNewTemplates: vi.fn(),
  createDesktopItem: vi.fn(),
}));

vi.mock("../shared/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/ipc")>();
  return {
    ...actual,
    listDesktopNewTemplates: ipcMocks.listDesktopNewTemplates,
    createDesktopItem: ipcMocks.createDesktopItem,
  };
});

describe("desktopNewMenu 与级联右键子菜单", () => {
  beforeEach(() => {
    clearDesktopNewTemplatesCache();
    ipcMocks.listDesktopNewTemplates.mockReset();
    ipcMocks.createDesktopItem.mockReset();
    ipcMocks.listDesktopNewTemplates.mockResolvedValue([
      {
        id: "folder",
        label: "文件夹",
        extension: "",
        defaultName: "新建文件夹",
        isDir: true,
        iconKind: "folder",
      },
      {
        id: "txt",
        label: "文本文档",
        extension: ".txt",
        defaultName: "新建文本文档.txt",
        isDir: false,
        iconKind: "text",
      },
      {
        id: "docx",
        label: "Word 文档",
        extension: ".docx",
        defaultName: "新建 Word 文档.docx",
        isDir: false,
        iconKind: "doc",
      },
    ]);
  });

  afterEach(() => {
    act(() => {
      closeDeckContextMenu();
    });
  });

  it("子菜单靠右边界自动向左翻折，靠底边自动向上抬起", () => {
    const rightOpen = resolveSubmenuCoords(
      { left: 60, right: 300, top: 120 },
      272,
      300,
      1280,
      720,
    );
    expect(rightOpen.left).toBe(306);
    expect(rightOpen.origin).toBe("top left");

    const flipLeft = resolveSubmenuCoords(
      { left: 1000, right: 1246, top: 520 },
      272,
      300,
      1280,
      720,
    );
    expect(flipLeft.left).toBe(722);
    expect(flipLeft.top).toBe(412);
    expect(flipLeft.origin).toBe("bottom right");
  });

  it("buildDesktopNewMenuAction 缓存模板并构建文件夹/模板/自定义文件子菜单", async () => {
    const onCreated = vi.fn();
    const action = await buildDesktopNewMenuAction({ onCreated });
    await buildDesktopNewMenuAction({ onCreated });

    expect(ipcMocks.listDesktopNewTemplates).toHaveBeenCalledTimes(1);
    expect(action.id).toBe("desktopNew");
    expect(action.children?.map((c) => c.id)).toEqual([
      "desktop-new-folder",
      "desktop-new-txt",
      "desktop-new-docx",
      "desktop-new-custom-file",
    ]);

    ipcMocks.createDesktopItem.mockResolvedValueOnce({
      path: "C:\\Users\\demo\\Desktop\\新建文本文档.txt",
      name: "新建文本文档.txt",
      isDir: false,
    });
    const txtAction = action.children?.[1];
    const feedback = await txtAction?.onSelect?.();
    expect(ipcMocks.createDesktopItem).toHaveBeenCalledWith({ templateId: "txt" });
    expect(onCreated).toHaveBeenCalledWith({
      path: "C:\\Users\\demo\\Desktop\\新建文本文档.txt",
      name: "新建文本文档.txt",
      isDir: false,
    });
    expect(feedback).toBe("已新建「新建文本文档.txt」");
  });

  it("DeckContextMenuHost 支持悬浮展开新建子菜单、键盘返回及自定义文件内联创建", async () => {
    const onCreated = vi.fn();
    const newAction = await buildDesktopNewMenuAction({ onCreated });
    ipcMocks.createDesktopItem.mockResolvedValueOnce({
      path: "C:\\Users\\demo\\Desktop\\notes.json",
      name: "notes.json",
      isDir: false,
    });

    render(<DeckContextMenuHost />);
    act(() => {
      openDeckContextMenu({
        kind: "custom",
        title: "琥珀工作区",
        badge: "聚合",
        x: 100,
        y: 100,
        actions: [
          { id: "toggleAtlas", label: "展开全部", icon: "eye", onSelect: vi.fn() },
          newAction,
        ],
      });
    });

    const newItem = await screen.findByTestId("ctx-item-desktopNew");
    fireEvent.mouseEnter(newItem);
    const submenu = await screen.findByTestId("deck-context-submenu");
    expect(submenu).toBeTruthy();

    // 按左箭头先收起子菜单，不关闭主菜单
    fireEvent.keyDown(document, { key: "ArrowLeft" });
    await waitFor(() =>
      expect(screen.queryByTestId("deck-context-submenu")).toBeNull(),
    );
    expect(screen.getByTestId("ctx-item-desktopNew")).toBeTruthy();

    // 点击「新建」重新展开，再进入「新建自定义文件…」内联表单
    fireEvent.click(screen.getByTestId("ctx-item-desktopNew"));
    const customBtn = await screen.findByTestId(
      "ctx-sub-item-desktop-new-custom-file",
    );
    fireEvent.click(customBtn);

    const input = await screen.findByTestId("deck-context-menu-input");
    // 校验非法文件名
    fireEvent.change(input, { target: { value: "bad:name.txt" } });
    fireEvent.submit(screen.getByTestId("deck-context-menu-input-form"));
    expect(await screen.findByTestId("deck-context-menu-input-error")).toBeTruthy();

    // 输入合法文件名并提交
    fireEvent.change(input, { target: { value: "notes.json" } });
    fireEvent.submit(screen.getByTestId("deck-context-menu-input-form"));

    await waitFor(() =>
      expect(ipcMocks.createDesktopItem).toHaveBeenCalledWith({
        templateId: "custom",
        name: "notes.json",
      }),
    );
    expect(onCreated).toHaveBeenCalledWith({
      path: "C:\\Users\\demo\\Desktop\\notes.json",
      name: "notes.json",
      isDir: false,
    });
    expect((await screen.findByTestId("deck-context-menu-toast")).textContent).toContain(
      "已新建「notes.json」",
    );
  });
});
