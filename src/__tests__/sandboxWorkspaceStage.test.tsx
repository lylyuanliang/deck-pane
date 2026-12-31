import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SandboxWorkspaceStage } from "../components/SandboxWorkspaceStage";
import { listenDesktopShortcutsChanged, listenPluginsUpdated, readPluginEntry, readWorkspaceLayoutConfig } from "../shared/ipc";
import { clearDesktopNewTemplatesCache } from "../shared/desktopNewMenu";
import { WORKSPACE_LAYOUT_RESTORED_EVENT, WORKSPACE_LAYOUT_RESTORED_KEY } from "../shared/customWorkspaceSnapshot";
import { registerContextMenuHost, type DeckContextMenuRequest } from "../shared/nativeContextMenu";
import type { SandboxLayout } from "../shared/sandboxWorkspace";
import type { CardInstance } from "../shared/types";

vi.mock("../shared/ipc", async importOriginal => ({
  ...await importOriginal<typeof import("../shared/ipc")>(),
  readPluginEntry: vi.fn(async () => "<main>测试工作区</main>"),
  readWorkspaceLayoutConfig: vi.fn(async () => ({ display: "compact" })),
  listenDesktopShortcutsChanged: vi.fn(async () => () => {}),
  listenPluginsUpdated: vi.fn(async () => () => {}),
  listDesktopNewTemplates: vi.fn(async () => [
    { id: "folder", label: "文件夹", extension: "", defaultName: "新建文件夹", isDir: true, iconKind: "folder" },
    { id: "txt", label: "文本文档", extension: ".txt", defaultName: "新建文本文档.txt", isDir: false, iconKind: "text" },
  ]),
  createDesktopItem: vi.fn(async ({ templateId }: { templateId: string }) => ({
    path: `C:\\Users\\demo\\Desktop\\${templateId === "folder" ? "新建文件夹" : "新建文本文档.txt"}`,
    name: templateId === "folder" ? "新建文件夹" : "新建文本文档.txt",
    isDir: templateId === "folder",
  })),
}));

function input() {
  return {
    layout: {
      pluginId: "test.layout", layoutId: "desk", key: "test", entry: "dist/index.html",
      permissions: ["workspace.read"], replaces: [], siblingThemeIds: ["test-theme"],
    } as SandboxLayout,
    plugins: [], enabledPluginIds: ["test.layout"], layoutLocked: false,
    width: 1200, height: 800, visible: true,
    dockEdge: "bottom" as const, themeTokens: { "--td-accent": "gold" },
    onHitChange: vi.fn(), onFailure: vi.fn(),
    cards: [{
      id: "card", kind: "container", title: "工具", hidden: false,
      items: [{ id: "project", type: "file", title: "项目", targetPath: "C:\\local\\demo.md" }],
    }] as CardInstance[],
  };
}

describe("沙箱工作区桌面接线", () => {
  const listen = vi.mocked(listenDesktopShortcutsChanged);
  beforeEach(() => {
    listen.mockClear();
    vi.mocked(listenPluginsUpdated).mockClear();
    vi.mocked(readPluginEntry).mockResolvedValue("<main>测试工作区</main>");
    window.localStorage.clear();
  });

  it("挂载独立 iframe，向同一实例推送主题、容器变化和暂停信号", async () => {
    const props = input();
    const { rerender, unmount } = render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.srcdoc).toContain("测试工作区");
    expect(readPluginEntry).toHaveBeenCalledWith("test.layout", "dist/index.html");
    expect(readWorkspaceLayoutConfig).toHaveBeenCalledWith("test.layout", "desk");
    const sent = vi.spyOn(frame.contentWindow!, "postMessage");
    fireEvent.load(frame);
    const first = sent.mock.calls.at(-1)?.[0];
    expect(first).toMatchObject({
      type: "td-plugin-context", config: { display: "compact" },
      workspace: { visible: true, entries: [{ id: "card", items: [{ title: "项目" }] }] },
    });
    expect(JSON.stringify(first)).not.toContain("demo.md");
    rerender(<SandboxWorkspaceStage {...props} layout={{ ...props.layout }} cards={[...props.cards]}
      themeTokens={{ ...props.themeTokens }} />);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(listen).not.toHaveBeenCalled();
    rerender(<SandboxWorkspaceStage {...props} cards={[]} themeTokens={{"--td-accent":"blue"}} visible={false}/>);
    expect(screen.getByTitle("主题工作区")).toBe(frame);
    expect(sent.mock.calls.at(-1)?.[0]).toMatchObject({
      workspace: { visible:false, entries:[] }, themeTokens: {"--td-accent":"blue"},
    });
    unmount();
    expect(props.onHitChange).toHaveBeenLastCalledWith("workspace:test", []);
  });

  it("仅 fs.read 授权的工作区接收桌面事件，刷新上下文不重复订阅，卸载后不再推送", async () => {
    const stop = vi.fn();
    listen.mockResolvedValueOnce(stop);
    const props = input();
    props.layout.permissions = ["fs.read"];
    const { rerender, unmount } = render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    const sent = vi.spyOn(frame.contentWindow!, "postMessage");
    fireEvent.load(frame);
    rerender(<SandboxWorkspaceStage {...props} width={950} layout={{ ...props.layout }} />);
    expect(listen).toHaveBeenCalledTimes(1);
    const notify = listen.mock.calls[0][0];
    const item = { name: "画板", path: "D:\\画板.lnk", kind: "app" };
    sent.mockClear();
    notify({ shortcuts: [{ ...item, scope: "user", iconDataUrl: "测试图标" }], renames: [] });
    expect(sent).toHaveBeenCalledWith({
      type: "td-host-event", pluginId: props.layout.pluginId, event: "desktop.shortcutsChanged",
      payload: { shortcuts: [{ ...item, scope: "user", iconSrc: "测试图标" }], renames: [] },
    }, "*");
    unmount();
    expect(stop).toHaveBeenCalledTimes(1);
    notify({ shortcuts: [], renames: [] });
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("切换插件时立即丢弃旧回调，迟到的订阅仍会注销", async () => {
    const props = input();
    props.layout.permissions = ["fs.read"];
    const stop = vi.fn();
    let finish!: (fn: () => void) => void;
    listen.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { rerender } = render(<SandboxWorkspaceStage key="first" {...props} />);
    const first = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    fireEvent.load(first);
    const notify = listen.mock.calls[0][0];
    rerender(<SandboxWorkspaceStage key="second" {...input()} />);
    const second = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    const sent = vi.spyOn(second.contentWindow!, "postMessage");
    fireEvent.load(second);
    sent.mockClear();
    notify({ shortcuts: [], renames: [] });
    expect(sent).not.toHaveBeenCalled();
    await act(async () => { finish(stop); });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(listen).toHaveBeenCalledTimes(1);
  });

  it("订阅失败仍可加载工作区，刷新 iframe 重新注入初始上下文", async () => {
    listen.mockRejectedValueOnce(new Error("订阅失败"));
    const props = input();
    props.layout.permissions = ["fs.read"];
    render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    const sent = vi.spyOn(frame.contentWindow!, "postMessage");
    fireEvent.load(frame);
    fireEvent.load(frame);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(props.onFailure).not.toHaveBeenCalled();
  });

  it("仅接收对应沙箱的消息，命中限制在视口内", async () => {
    const props = input();
    render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    const data = {
      type:"td-rpc-request", reqId:"1", pluginId:"test.layout", method:"hitRegion.setShapes",
      params:{ shapes:[{kind:"rect", x:10, y:20, width:5000, height:5000}] },
    };
    props.onHitChange.mockClear();
    act(() => { window.dispatchEvent(new MessageEvent("message", { origin:"null", source:window, data })); });
    expect(props.onHitChange).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new MessageEvent("message", { origin:"null", source:frame.contentWindow, data })); });
    expect(props.onHitChange).toHaveBeenCalledWith("workspace:test", [
      {kind:"rect", x:10, y:20, width:1190, height:780},
    ]);
    // 首次命中已记录真实的 performance.now()，只推进定时器，保持时钟基准一致。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      act(() => {
        window.dispatchEvent(new MessageEvent("message", { origin:"null", source:frame.contentWindow, data }));
        vi.advanceTimersByTime(150);
      });
      expect(props.onHitChange).toHaveBeenCalledTimes(1);
      data.params.shapes[0].width = 240;
      act(() => {
        window.dispatchEvent(new MessageEvent("message", { origin:"null", source:frame.contentWindow, data }));
        vi.advanceTimersByTime(150);
      });
      expect(props.onHitChange).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("不向未授权布局发送入口，配置损坏时不挂载脚本", async () => {
    const props = input();
    props.layout.permissions = [];
    const { unmount } = render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    const send = vi.spyOn(frame.contentWindow!, "postMessage");
    fireEvent.load(frame);
    expect(JSON.stringify(send.mock.calls.at(-1)?.[0])).not.toContain("项目");
    unmount();
    vi.mocked(readWorkspaceLayoutConfig).mockRejectedValueOnce(new Error("配置损坏"));
    render(<SandboxWorkspaceStage {...props} />);
    await waitFor(() => expect(props.onFailure).toHaveBeenCalledTimes(1));
    expect(screen.queryByTitle("主题工作区")).toBeNull();
  });

  it("方案 A 槽位内卡片使用内嵌定位（relative），不再 fixed 跳到左上角覆盖目录", async () => {
    const props = input();
    props.cards = [{
      id: "card", kind: "container", title: "工具", hidden: false, pinnedInDrawer: false, drawerOrder: 0,
      desktopLayout: { xPct: 0.72, yPct: 0.55, width: 304, height: 320 },
      items: [],
    }] as CardInstance[];
    const { container } = render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    const slotReq = {
      type: "td-rpc-request", reqId: "slot-1", pluginId: "test.layout", method: "workspace.setSlots",
      params: { slots: [{ cardId: "card", x: 320, y: 120, width: 700, height: 500 }] },
    };
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { origin: "null", source: frame.contentWindow, data: slotReq }));
    });
    const wrapper = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-workspace-slot-id="card"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(wrapper.style.transform).toBe("translate3d(320px, 120px, 0)");
    expect(wrapper.style.width).toBe("700px");
    expect(wrapper.style.height).toBe("500px");
    const cardSection = wrapper.querySelector<HTMLElement>('[data-card-id="card"]');
    expect(cardSection).not.toBeNull();
    expect(cardSection!.className).toContain("relative");
    expect(cardSection!.className).toContain("w-full");
    expect(cardSection!.className).toContain("h-full");
    expect(cardSection!.className).not.toContain("fixed");
  });

  it("仅在显式请求时回传可见内容高度，支持收缩、限高和放大时退出测量", async () => {
    const props = input();
    const original = { xPct: 0, yPct: 0, width: 304, height: 486 };
    props.cards[0].desktopLayout = { ...original };
    const callbacks = new Map<Element, ResizeObserverCallback>();
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(el: Element) { callbacks.set(el, this.callback); }
      unobserve(el: Element) { callbacks.delete(el); }
      disconnect() {
        for (const [el, fn] of callbacks) if (fn === this.callback) callbacks.delete(el);
      }
    });
    const { container, unmount } = render(<SandboxWorkspaceStage {...props} />);
    try {
      const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
      const sent = vi.spyOn(frame.contentWindow!, "postMessage");
      const publish = (extra: Record<string, unknown>) => act(() => {
        window.dispatchEvent(new MessageEvent("message", {
          origin: "null", source: frame.contentWindow,
          data: {
            type: "td-rpc-request", reqId: "fit", pluginId: "test.layout", method: "workspace.setSlots",
            params: { slots: [{ cardId:"card", x:0, y:0, width:480, height:320, frameless:true, ...extra }] },
          },
        }));
      });
      publish({});
      const shell = await waitFor(() => {
        const el = container.querySelector<HTMLElement>('[data-td-preview="true"]');
        expect(el).not.toBeNull();
        return el!;
      });
      expect(shell.dataset.workspaceFit).toBeUndefined();
      publish({ fitMaxHeight: 450 });
      await waitFor(() => expect(shell.dataset.workspaceFit).toBe("true"));
      const notify = callbacks.get(shell)!;
      for (const blockSize of [121.2, 121.2, 620, 165]) {
        notify([{ target:shell, borderBoxSize:[{ blockSize }] } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      }
      const messages = sent.mock.calls.map(([data]) => data).filter(m => m.event === "workspace.slotHeight");
      expect(messages.map(m => m.payload.height)).toEqual([122, 450, 165]);
      expect(messages[0].payload).toEqual({ cardId:"card", width:480, height:122, frameless:true, fitMaxHeight:450 });
      publish({ fitMaxHeight:450, expanded:true });
      await waitFor(() => expect(shell.dataset.workspaceFit).toBeUndefined());
      expect(callbacks.has(shell)).toBe(false);
      expect(props.cards[0].desktopLayout).toEqual(original);
    } finally {
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it("放大/还原按钮并入 CardShell 单行标题栏，点击后向沙箱发送 workspace.toggleExpandCard", async () => {
    const props = input();
    props.cards = [{
      id: "card", kind: "container", title: "开发工具", hidden: false, pinnedInDrawer: false, drawerOrder: 0,
      desktopLayout: { xPct: 0, yPct: 0, width: 304, height: 320 },
      items: [],
    }] as CardInstance[];
    const { container } = render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    const sent = vi.spyOn(frame.contentWindow!, "postMessage");
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "null",
        source: frame.contentWindow,
        data: {
          type: "td-rpc-request", reqId: "slot-expand-1", pluginId: "test.layout", method: "workspace.setSlots",
          params: {
            slots: [{ cardId: "card", x: 320, y: 120, width: 700, height: 320, expanded: false }],
            occluders: [],
          },
        },
      }));
    });
    const expandBtn = await waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>('[data-testid="workspace-slot-expand-card"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    expect(expandBtn.textContent).toBe("放大");
    const headerActions = container.querySelector('[data-testid="card-header-actions"]');
    expect(headerActions?.contains(expandBtn)).toBe(true);
    sent.mockClear();
    fireEvent.click(expandBtn);
    expect(sent).toHaveBeenCalledWith({
      type: "td-host-event",
      pluginId: "test.layout",
      event: "workspace.toggleExpandCard",
      payload: { cardId: "card" },
    }, "*");
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "null",
        source: frame.contentWindow,
        data: {
          type: "td-rpc-request", reqId: "slot-expand-2", pluginId: "test.layout", method: "workspace.setSlots",
          params: {
            slots: [{ cardId: "card", x: 320, y: 120, width: 700, height: 500, expanded: true }],
            occluders: [],
          },
        },
      }));
    });
    await waitFor(() => expect(expandBtn.textContent).toBe("还原"));
  });

  it("沙箱浮层上报 occluders 时保留槽位卡片并应用精确 clipPath 镂空", async () => {
    const props = input();
    props.cards = [{
      id: "card", kind: "container", title: "快捷命令台", hidden: false, pinnedInDrawer: false, drawerOrder: 0,
      desktopLayout: { xPct: 0, yPct: 0, width: 304, height: 320 },
      items: [],
    }] as CardInstance[];
    const { container } = render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "null",
        source: frame.contentWindow,
        data: {
          type: "td-rpc-request", reqId: "slot-occ-1", pluginId: "test.layout", method: "workspace.setSlots",
          params: {
            slots: [{ cardId: "card", x: 200, y: 100, width: 600, height: 400, expanded: false }],
            occluders: [{ x: 400, y: 150, width: 300, height: 250 }],
          },
        },
      }));
    });
    const wrapper = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-workspace-slot-id="card"]');
      expect(el).not.toBeNull();
      return el!;
    });
    // 卡片本身未被卸载，且 clipPath 仅镂空浮层重叠区 (200..500, 50..300)
    expect(wrapper.querySelector('[data-card-id="card"]')).not.toBeNull();
    expect(wrapper.style.clipPath).toContain("path(");
    expect(wrapper.style.clipPath).toContain("M0 0H600V50H0Z");
    expect(wrapper.style.clipPath).toContain("M0 50H200V300H0Z");
    expect(wrapper.style.clipPath).toContain("M500 50H600V300H500Z");
    expect(wrapper.style.clipPath).toContain("M0 300H600V400H0Z");
  });

  it("非私密卡片槽位切走后进入 LRU 热缓存隐藏不卸载，私密卡片切走后立即卸载", async () => {
    const props = input();
    props.cards = [
      {
        id: "normal-a", kind: "container", title: "普通卡A", hidden: false, pinnedInDrawer: false, drawerOrder: 0,
        desktopLayout: { xPct: 0, yPct: 0, width: 320, height: 320 }, items: [],
      },
      {
        id: "vault-b", kind: "vault", title: "密钥保险箱", hidden: false, pinnedInDrawer: false, drawerOrder: 1,
        desktopLayout: { xPct: 0, yPct: 0, width: 320, height: 280 }, items: [],
      },
      {
        id: "normal-c", kind: "container", title: "普通卡C", hidden: false, pinnedInDrawer: false, drawerOrder: 2,
        desktopLayout: { xPct: 0, yPct: 0, width: 320, height: 320 }, items: [],
      },
    ] as CardInstance[];
    const { container } = render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    const sendSlots = (slots: Array<Record<string, unknown>>, reqId: string) => {
      act(() => {
        window.dispatchEvent(new MessageEvent("message", {
          origin: "null",
          source: frame.contentWindow,
          data: {
            type: "td-rpc-request", reqId, pluginId: "test.layout", method: "workspace.setSlots",
            params: { slots, occluders: [] },
          },
        }));
      });
    };

    sendSlots([{ cardId: "normal-a", x: 100, y: 100, width: 400, height: 320 }], "ka-1");
    await waitFor(() => expect(container.querySelector('[data-workspace-slot-id="normal-a"]')).not.toBeNull());

    sendSlots([{ cardId: "vault-b", x: 100, y: 100, width: 400, height: 280 }], "ka-2");
    await waitFor(() => {
      const a = container.querySelector<HTMLElement>('[data-workspace-slot-id="normal-a"]');
      expect(a).not.toBeNull();
      expect(a!.getAttribute("data-workspace-slot-active")).toBe("false");
      expect(a!.getAttribute("aria-hidden")).toBe("true");
      expect(a!.getAttribute("data-hit-region")).toBeNull();
      expect(container.querySelector('[data-workspace-slot-id="vault-b"]')).not.toBeNull();
    });

    sendSlots([{ cardId: "normal-c", x: 100, y: 100, width: 400, height: 320 }], "ka-3");
    await waitFor(() => {
      // 私密卡切走必须立即卸载，普通卡 A 继续热缓存保留
      expect(container.querySelector('[data-workspace-slot-id="vault-b"]')).toBeNull();
      expect(container.querySelector('[data-workspace-slot-id="normal-a"]')).not.toBeNull();
      expect(container.querySelector('[data-workspace-slot-id="normal-c"]')?.getAttribute("data-workspace-slot-active")).toBe("true");
    });
  });

  it("内嵌槽位卡片清除 backgroundImage 防止分界线，并透传序号徽标与配色属性", async () => {
    const props = input();
    props.layout = { ...props.layout, options: { palette: "alpine" } };
    props.cards = [{
      id: "dev", kind: "container", title: "开发工具 & 入口", hidden: false, pinnedInDrawer: false, drawerOrder: 0,
      desktopLayout: { xPct: 0, yPct: 0, width: 320, height: 320 }, items: [],
    }] as CardInstance[];
    const { container } = render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "null",
        source: frame.contentWindow,
        data: {
          type: "td-rpc-request", reqId: "slot-style-1", pluginId: "test.layout", method: "workspace.setSlots",
          params: {
            slots: [{ cardId: "dev", x: 300, y: 120, width: 640, height: 320, frameless: true, ordinal: "05" }],
            occluders: [],
          },
        },
      }));
    });
    const wrapper = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-workspace-slot-id="dev"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(wrapper.getAttribute("data-workspace-slot-frameless")).toBe("true");
    expect(wrapper.getAttribute("data-workspace-slot-palette")).toBe("alpine");
    expect(wrapper.getAttribute("data-workspace-slot-ordinal")).toBe("05");
    expect(wrapper.querySelector('[data-workspace-slot-ordinal-badge="true"]')?.textContent).toBe("05");
    const shell = wrapper.querySelector<HTMLElement>('[data-card-id="dev"]');
    expect(shell?.getAttribute("data-td-preview")).toBe("true");
    expect(shell?.style.backgroundImage).toBe("none");
  });

  it("响应沙箱 ui.contextMenu 请求并回传移除与自定义菜单动作事件", async () => {
    const captured: { current: DeckContextMenuRequest | null } = { current: null };
    const unregister = registerContextMenuHost((req) => {
      captured.current = req;
    });
    try {
      const props = input();
      render(<SandboxWorkspaceStage {...props} />);
      const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
      const sent = vi.spyOn(frame.contentWindow!, "postMessage");

      act(() => {
        window.dispatchEvent(new MessageEvent("message", {
          origin: "null",
          source: frame.contentWindow,
          data: {
            type: "td-rpc-request",
            reqId: "ctx-1",
            pluginId: "test.layout",
            method: "ui.contextMenu",
            params: {
              kind: "local-path",
              requestId: "r-1",
              path: "C:\\Users\\demo\\Desktop\\video.mp4",
              isDir: false,
              title: "video.mp4",
              x: 100,
              y: 120,
              allowRemove: true,
            },
          },
        }));
      });

      await waitFor(() => expect(captured.current?.kind).toBe("local-path"));
      const fileMenu = captured.current;
      expect(fileMenu && fileMenu.kind === "local-path" ? fileMenu.path : "").toBe("C:\\Users\\demo\\Desktop\\video.mp4");
      if (fileMenu && fileMenu.kind === "local-path") {
        fileMenu.onRemove?.();
      }
      expect(sent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "td-host-event",
          pluginId: "test.layout",
          event: "workspace.contextMenuResult",
          payload: { requestId: "r-1", action: "removed" },
        }),
        "*",
      );

      act(() => {
        window.dispatchEvent(new MessageEvent("message", {
          origin: "null",
          source: frame.contentWindow,
          data: {
            type: "td-rpc-request",
            reqId: "ctx-2",
            pluginId: "test.layout",
            method: "ui.contextMenu",
            params: {
              kind: "custom",
              requestId: "r-2",
              title: "琥珀工作区",
              x: 40,
              y: 50,
              actions: [{ id: "preferences", label: "个性化", icon: "star" }],
            },
          },
        }));
      });

      await waitFor(() => expect(captured.current?.kind).toBe("custom"));
      const blankMenu = captured.current;
      if (blankMenu && blankMenu.kind === "custom") {
        await blankMenu.actions[0].onSelect?.();
      }
      expect(sent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "td-host-event",
          pluginId: "test.layout",
          event: "workspace.contextMenuAction",
          payload: { requestId: "r-2", actionId: "preferences" },
        }),
        "*",
      );
    } finally {
      unregister();
    }
  });

  it("为接管 desktop-organizer 的工作区注入新建二级菜单并回传 created 事件", async () => {
    clearDesktopNewTemplatesCache();
    const captured: { current: DeckContextMenuRequest | null } = { current: null };
    const unregister = registerContextMenuHost((req) => {
      captured.current = req;
    });
    try {
      const props = input();
      props.layout = { ...props.layout, replaces: ["desktop-organizer"] };
      render(<SandboxWorkspaceStage {...props} />);
      const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
      const sent = vi.spyOn(frame.contentWindow!, "postMessage");

      act(() => {
        window.dispatchEvent(new MessageEvent("message", {
          origin: "null",
          source: frame.contentWindow,
          data: {
            type: "td-rpc-request",
            reqId: "ctx-new-1",
            pluginId: "test.layout",
            method: "ui.contextMenu",
            params: {
              kind: "custom",
              requestId: "r-new-1",
              title: "琥珀工作区",
              x: 40,
              y: 50,
              actions: [
                { id: "desktopNew", label: "新建", icon: "folder-plus", builtin: "desktop-new" },
                { id: "preferences", label: "个性化", icon: "star" },
              ],
            },
          },
        }));
      });

      await waitFor(() => expect(captured.current?.kind).toBe("custom"));
      const menu = captured.current;
      expect(menu && menu.kind === "custom" ? menu.actions[0].children?.length : 0).toBe(3);
      if (menu && menu.kind === "custom") {
        await menu.actions[0].children?.[1].onSelect?.();
      }
      expect(sent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "td-host-event",
          pluginId: "test.layout",
          event: "workspace.contextMenuResult",
          payload: {
            requestId: "r-new-1",
            action: "created",
            item: {
              path: "C:\\Users\\demo\\Desktop\\新建文本文档.txt",
              name: "新建文本文档.txt",
              isDir: false,
            },
          },
        }),
        "*",
      );
    } finally {
      unregister();
    }
  });

  it("向沙箱工作区上下文透传 singleClickOpen 并随设置切换即时更新", async () => {
    const props = { ...input(), singleClickOpen: false };
    const { rerender } = render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    const sent = vi.spyOn(frame.contentWindow!, "postMessage");
    fireEvent.load(frame);

    await waitFor(() =>
      expect(sent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "td-plugin-context",
          workspace: expect.objectContaining({ singleClickOpen: false }),
        }),
        "*",
      ),
    );

    sent.mockClear();
    rerender(<SandboxWorkspaceStage {...props} singleClickOpen={true} />);
    await waitFor(() =>
      expect(sent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "td-plugin-context",
          workspace: expect.objectContaining({ singleClickOpen: true }),
        }),
        "*",
      ),
    );
  });

  it("省略 rendering 的默认沙箱插件卡不会触发 useWorkspaceSlotFit 测量覆盖推荐高度", async () => {
    const props = input();
    props.cards = [{
      id: "clip-1",
      kind: "plugin",
      pluginTypeId: "clipboard-history",
      title: "剪贴板历史",
      hidden: false,
      pinnedInDrawer: false,
      drawerOrder: 0,
      desktopLayout: { xPct: 0, yPct: 0, width: 280, height: 260 },
      items: [],
    }] as CardInstance[];
    props.plugins = [{
      manifest: {
        apiVersion: "1.0",
        id: "builtin.clipboard",
        name: "剪贴板历史",
        version: "2.0.1",
        permissions: [],
        contributes: {
          cardTypes: [{
            typeId: "clipboard-history",
            title: "剪贴板历史",
            entry: "dist/index.html",
            defaultSize: { width: 280, height: 260 },
            workspaceSize: { preferredHeight: 560, maxHeight: 720 },
          }],
        },
      },
      enabled: true,
      themes: [],
      dir: "",
    }] as never;
    const { container } = render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "null",
        source: frame.contentWindow,
        data: {
          type: "td-rpc-request",
          reqId: "slot-fit-sandbox",
          pluginId: "test.layout",
          method: "workspace.setSlots",
          params: {
            slots: [{
              cardId: "clip-1",
              x: 400,
              y: 100,
              width: 520,
              height: 560,
              expanded: false,
              fitMaxHeight: 720,
            }],
          },
        },
      }));
    });
    await waitFor(() =>
      expect(container.querySelector('[data-workspace-slot-id="clip-1"]')).not.toBeNull(),
    );
    expect(container.querySelector('[data-workspace-fit="true"]')).toBeNull();
  });

  it("收到 td-workspace-slot-positions 快路径消息时直接更新 transform 与 clipPath", async () => {
    const props = input();
    props.cards = [{
      id: "todo", kind: "container", title: "Todo", hidden: false, pinnedInDrawer: false, drawerOrder: 0,
      desktopLayout: { xPct: 0, yPct: 0, width: 400, height: 320 }, items: [],
    }] as CardInstance[];
    const { container } = render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "null",
        source: frame.contentWindow,
        data: {
          type: "td-rpc-request", reqId: "fast-init", pluginId: "test.layout", method: "workspace.setSlots",
          params: {
            slots: [{ cardId: "todo", x: 300, y: 200, width: 600, height: 320, frameless: true }],
            occluders: [],
          },
        },
      }));
    });
    const wrapper = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-workspace-slot-id="todo"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(wrapper.style.transform).toBe("translate3d(300px, 200px, 0)");

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "null",
        source: frame.contentWindow,
        data: {
          type: "td-workspace-slot-positions",
          positions: [{ cardId: "todo", x: 300, y: 84.5, clipTop: 24.5, clipBottom: 0 }],
        },
      }));
    });
    expect(wrapper.style.transform).toBe("translate3d(300px, 84.5px, 0)");
    expect(wrapper.style.clipPath).toBe("inset(24.5px 0px 0px 0px)");
  });

  it("更新其他卡片插件（工作区 HTML 未变）时不卸载重载 iframe", async () => {
    const props = input();
    render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    fireEvent.load(frame);
    const notify = vi.mocked(listenPluginsUpdated).mock.calls[0]?.[0];
    expect(notify).toBeDefined();

    await act(async () => {
      notify!([]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTitle("主题工作区")).toBe(frame);
    expect(props.onFailure).not.toHaveBeenCalled();
  });

  it("工作区入口变化或历史恢复触发重载时，等配置就绪后再挂载新 iframe 并正常注入上下文", async () => {
    const props = input();
    render(<SandboxWorkspaceStage {...props} />);
    const first = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    fireEvent.load(first);

    let finishConfig!: (v: Record<string, unknown>) => void;
    vi.mocked(readWorkspaceLayoutConfig).mockImplementationOnce(
      () => new Promise(resolve => { finishConfig = resolve; }),
    );
    vi.mocked(readPluginEntry).mockResolvedValue("<main>新版工作区</main>");
    const notify = vi.mocked(listenPluginsUpdated).mock.calls[0]?.[0];
    await act(async () => {
      notify!([]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByTitle("主题工作区")).toBeNull();
    await act(async () => {
      finishConfig({ display: "restored" });
      await Promise.resolve();
    });
    const second = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    expect(second).not.toBe(first);
    expect(second.srcdoc).toContain("新版工作区");
    const sent = vi.spyOn(second.contentWindow!, "postMessage");
    fireEvent.load(second);
    expect(sent.mock.calls.at(-1)?.[0]).toMatchObject({
      type: "td-plugin-context",
      config: { display: "restored" },
    });
    expect(props.onFailure).not.toHaveBeenCalled();

    let finishRestoreConfig!: (v: Record<string, unknown>) => void;
    vi.mocked(readWorkspaceLayoutConfig).mockImplementationOnce(
      () => new Promise(resolve => { finishRestoreConfig = resolve; }),
    );
    vi.mocked(readPluginEntry).mockResolvedValueOnce("<main>新版工作区</main>");
    window.localStorage.setItem(
      WORKSPACE_LAYOUT_RESTORED_KEY,
      JSON.stringify({ pluginId: props.layout.pluginId, layoutId: props.layout.layoutId, ts: Date.now() }),
    );
    await act(async () => {
      window.dispatchEvent(new Event(WORKSPACE_LAYOUT_RESTORED_EVENT));
      await Promise.resolve();
    });
    expect(screen.queryByTitle("主题工作区")).toBeNull();
    await act(async () => {
      finishRestoreConfig({ display: "from-history" });
      await Promise.resolve();
    });
    const third = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    const sentThird = vi.spyOn(third.contentWindow!, "postMessage");
    fireEvent.load(third);
    expect(sentThird.mock.calls.at(-1)?.[0]).toMatchObject({
      type: "td-plugin-context",
      config: { display: "from-history" },
    });
    expect(props.onFailure).not.toHaveBeenCalled();
  });

  it("可见时拦截非输入区 Ctrl+F 并向工作区转发 workspace.openSearch（输入区内放行）", async () => {
    const props = input();
    render(<SandboxWorkspaceStage {...props} />);
    const frame = await screen.findByTitle<HTMLIFrameElement>("主题工作区");
    const sent = vi.spyOn(frame.contentWindow!, "postMessage");

    const outerEvent = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true });
    window.dispatchEvent(outerEvent);
    expect(outerEvent.defaultPrevented).toBe(true);
    expect(sent).toHaveBeenCalledWith(
      {
        type: "td-host-event",
        pluginId: "test.layout",
        event: "workspace.openSearch",
        payload: {},
      },
      "*",
    );

    sent.mockClear();
    const field = document.createElement("input");
    document.body.appendChild(field);
    try {
      const innerEvent = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true, bubbles: true });
      field.dispatchEvent(innerEvent);
      expect(innerEvent.defaultPrevented).toBe(false);
      expect(sent).not.toHaveBeenCalled();
    } finally {
      field.remove();
    }
  });
});
