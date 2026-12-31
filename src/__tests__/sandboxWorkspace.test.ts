import { beforeEach, describe, expect, it, vi } from "vitest";
import { setEngine, setSearchAccess } from "../shared/workspaceFileSearch";
import { invoke } from "@tauri-apps/api/core";
import {
  launchTool, listDesktopShortcuts, openFolderOrTerminal, openSettingsWindow, openWindowsSettingsPage, readWorkspaceLayoutConfig,
  resolveShortcutIconSrc, saveWorkspaceLayoutConfig,
  type LoadedPlugin, type LoadedTheme,
} from "../shared/ipc";
import {
  buildSlotClipPath, buildWorkspaceCardSummaries, createWorkspaceBridge, isWorkspaceTransition, openWorkspaceStore,
  resolveSandboxLayout, sanitizeWorkspaceOccluders, sanitizeWorkspaceSlots, workspaceDesktopChange,
  type SandboxLayout,
} from "../shared/sandboxWorkspace";
import { resolveActiveTheme, resolveAvailableThemes } from "../shared/themeEngine";
import type { CardInstance, WorkspaceLayoutContribution } from "../shared/types";

// 只替换系统调用，权限分发、入口校验、主题解析和存储队列均走宿主实现。
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../shared/ipc", () => ({
  launchTool: vi.fn(),
  listDesktopShortcuts: vi.fn(),
  openFolderOrTerminal: vi.fn(),
  openSettingsWindow: vi.fn(),
  openWindowsSettingsPage: vi.fn(),
  readWorkspaceLayoutConfig: vi.fn(),
  resolveShortcutIconSrc: vi.fn(),
  saveWorkspaceLayoutConfig: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readWorkspaceLayoutConfig).mockResolvedValue({});
  vi.mocked(saveWorkspaceLayoutConfig).mockResolvedValue(undefined);
});

function plugin(id = "demo", overrides: Partial<WorkspaceLayoutContribution> = {}): LoadedPlugin {
  const layout: WorkspaceLayoutContribution = {
    layoutId: "demo.layout", name: "示例工作区", apiVersion: 1, rendering: "sandbox",
    entry: "dist/layout.html", defaultVariant: "compact", ...overrides,
  };
  return {
    pluginDir: "plugins/" + id,
    manifest: {
      apiVersion: "1.0", id, name: "示例", version: "1.0.0",
      permissions: ["workspace.read"], contributes: { workspaceLayouts: [layout] },
    },
    themes: [{
      id: "demo-theme", name: "示例主题", tokens: {}, css: "",
      workspace: { layout: { layoutId: layout.layoutId, config: { sides: 8 } } },
    }],
  };
}

const layout: SandboxLayout = {
  key: "demo-key", pluginId: "demo", layoutId: "demo.layout", entry: "dist/layout.html",
  permissions: [], replaces: [], siblingThemeIds: ["demo-theme"],
};

describe("沙箱工作区挂载", () => {
  it("多插件主题和布局同名时，只使用实际生效主题所属插件的入口和权限", () => {
    const first = plugin("first", { entry: "dist/first.html" });
    first.manifest.permissions = ["shell.launch"];
    const owner = plugin();
    const plugins = [first, owner];
    const enabled = ["first", "demo"];
    const theme = resolveActiveTheme(resolveAvailableThemes(plugins, enabled), "demo-theme");
    const found = resolveSandboxLayout(theme, plugins, enabled);
    expect(found).toMatchObject({
      pluginId: "demo", layoutId: "demo.layout", entry: "dist/layout.html",
      permissions: ["workspace.read"], variant: "compact", options: { sides: 8 },
    });
    expect(resolveSandboxLayout({ ...theme }, plugins, enabled)).toBeNull();
    expect(resolveSandboxLayout(theme, plugins, ["first"])).toBeNull();
    owner.manifest.contributes.workspaceLayouts = [];
    expect(resolveSandboxLayout(theme, plugins, enabled)).toBeNull();
  });

  it("主题指定变体优先，升级版本或修改权限后更换挂载键", () => {
    const owner = plugin();
    const theme = owner.themes[0];
    theme.workspace!.layout!.defaultVariant = "large";
    const resolve = () => resolveSandboxLayout(theme, [owner], ["demo"])!;
    const first = resolve();
    expect(first.variant).toBe("large");
    expect(resolve().key).toBe(first.key);
    owner.manifest.version = "1.1.0";
    const second = resolve();
    expect(second.key).not.toBe(first.key);
    owner.manifest.permissions = [];
    expect(resolve().key).not.toBe(second.key);
  });

  it("保留内置布局，跳过无入口、原生渲染和不支持的接口版本", () => {
    const invalid: Partial<WorkspaceLayoutContribution>[] = [
      { layoutId: "builtin.mechanical-reel" }, { rendering: "native" },
      { entry: undefined }, { entry: "" }, { apiVersion: 2 },
    ];
    for (const overrides of invalid) {
      const p = plugin("demo", overrides);
      expect(resolveSandboxLayout(p.themes[0], [p], ["demo"])).toBeNull();
    }
  });

  it("进入和同沙箱主题切换跳过经典重排，离开沙箱时允许目标主题接管并保留原卡片", () => {
    const regular: LoadedTheme = { id: "regular", name: "默认", tokens: {}, css: "" };
    const builtin = plugin("builtin", { layoutId: "builtin.mechanical-reel" }).themes[0];
    const sandbox = plugin().themes[0];
    const other = plugin("other", { layoutId: "other.layout" }).themes[0];
    expect(isWorkspaceTransition(regular, sandbox)).toBe(true);
    expect(isWorkspaceTransition(sandbox, regular)).toBe(false);
    expect(isWorkspaceTransition(sandbox, other)).toBe(true);
    expect(isWorkspaceTransition(builtin, sandbox)).toBe(true);
    expect(isWorkspaceTransition(sandbox, resolveActiveTheme(resolveAvailableThemes([], []), sandbox.id))).toBe(false);
    expect(isWorkspaceTransition(regular, builtin)).toBe(false);
    expect(isWorkspaceTransition(builtin, regular)).toBe(false);
  });
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

describe("工作区独立配置", () => {
  it("按提交次序保存，首次写入完成前不提前更新内存，重新挂载等待整个队列", async () => {
    const entered = gate();
    const finish = gate();
    let disk: Record<string, unknown> = { previous: 1 };
    vi.mocked(readWorkspaceLayoutConfig).mockImplementation(async () => disk);
    vi.mocked(saveWorkspaceLayoutConfig).mockImplementation(async (_plugin, _layout, value) => {
      entered.release();
      await finish.wait;
      disk = value;
    });
    const store = await openWorkspaceStore(layout);
    const first = store.set("active", 2);
    const second = store.set("pins", ["item"]);
    const reopened = openWorkspaceStore({ ...layout, key: "changed" });
    await entered.wait;
    try {
      expect(saveWorkspaceLayoutConfig).toHaveBeenCalledTimes(1);
      expect(readWorkspaceLayoutConfig).toHaveBeenCalledTimes(1);
      expect(store.get()).toEqual({ previous: 1 });
      await openWorkspaceStore({ ...layout, pluginId: "other" });
      expect(readWorkspaceLayoutConfig).toHaveBeenLastCalledWith("other", "demo.layout");
    } finally {
      finish.release();
    }
    await Promise.all([first, second]);
    expect(saveWorkspaceLayoutConfig).toHaveBeenNthCalledWith(
      1, "demo", "demo.layout", { previous: 1, active: 2 },
    );
    expect(saveWorkspaceLayoutConfig).toHaveBeenNthCalledWith(
      2, "demo", "demo.layout", { previous: 1, active: 2, pins: ["item"] },
    );
    expect((await reopened).get()).toEqual({ previous: 1, active: 2, pins: ["item"] });
  });

  it("失败不污染已提交状态，后续排队保存仍可完成", async () => {
    vi.mocked(readWorkspaceLayoutConfig).mockResolvedValue({ active: 3 });
    vi.mocked(saveWorkspaceLayoutConfig).mockRejectedValueOnce(new Error("写入失败"));
    const store = await openWorkspaceStore(layout);
    const failed = store.set("active", 5);
    const pending = store.set("dock", false);
    await expect(failed).rejects.toThrow("写入失败");
    await expect(pending).resolves.toEqual({ ok: true });
    expect(store.get()).toEqual({ active: 3, dock: false });
  });

  it("读取失败、格式异常及非法键值不会覆盖原配置", async () => {
    vi.mocked(readWorkspaceLayoutConfig).mockRejectedValueOnce(new Error("读取失败"));
    await expect(openWorkspaceStore(layout)).rejects.toThrow("读取失败");
    vi.mocked(readWorkspaceLayoutConfig).mockResolvedValueOnce([] as unknown as Record<string, unknown>);
    await expect(openWorkspaceStore(layout)).rejects.toThrow("布局配置格式错误");
    const store = await openWorkspaceStore(layout);
    for (const key of ["", "a/b", "a".repeat(81), 1]) {
      await expect(store.set(key, true)).rejects.toThrow("布局配置键值无效");
    }
    await expect(store.set("key", undefined)).rejects.toThrow("布局配置键值无效");
    expect(saveWorkspaceLayoutConfig).not.toHaveBeenCalled();
  });
});

function container(): CardInstance {
  return {
    id: "card", kind: "container", title: "常用", hidden: false,
    items: [
      { id: "tool", type: "tool", title: "画板", createdAt: "", updatedAt: "",
        toolConfig: { subtype: "exe", path: "D:\\示例\\画板.exe", workingDir: "D:\\示例" } },
      { id: "folder", type: "folder", title: "归档", createdAt: "", updatedAt: "", targetPath: "D:\\归档" },
    ],
    desktopLayout: { xPct: 0, yPct: 0, width: 200, height: 200 }, pinnedInDrawer: false, drawerOrder: 0,
  };
}

async function bridge(permissions: string[] = []) {
  const cards = [container()];
  const report = vi.fn(() => 1);
  const host = createWorkspaceBridge({ ...layout, permissions }, await openWorkspaceStore(layout), () => cards, report);
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    host.handleRpc({ reqId: "1", method, params });
  return { cards, report, rpc };
}

describe("工作区宿主桥", () => {
  const ids = { cardId: "card", itemId: "tool" };
  const launchPermissions = ["workspace.read", "shell.launch"];

  it("入口启动同时要求读取工作区与启动权限，不开放写卡片或保险箱能力", async () => {
    for (const permissions of [[], ["workspace.read"], ["shell.launch"]]) {
      const { rpc } = await bridge(permissions);
      expect((await rpc("shell.launch", ids)).error).toContain("未授权");
      expect((await rpc("workspace.write", ids)).error).toBeDefined();
      expect((await rpc("vault.read", ids)).error).toContain("禁止访问保险箱");
    }
    expect(launchTool).not.toHaveBeenCalled();
    expect(openFolderOrTerminal).not.toHaveBeenCalled();
  });

  it("按宿主当前记录启动文件和文件夹，撤销后不回退到传入的路径", async () => {
    const { rpc, cards } = await bridge(launchPermissions);
    expect((await rpc("shell.launch", ids)).result).toEqual({ ok: true });
    expect(launchTool).toHaveBeenCalledWith({ path: "D:\\示例\\画板.exe", workingDir: "D:\\示例" });
    await rpc("shell.launch", { cardId: "card", itemId: "folder" });
    expect(openFolderOrTerminal).toHaveBeenCalledWith("D:\\归档", false);
    cards[0].hidden = true;
    expect((await rpc("shell.launch", { ...ids, path: "D:\\替代.exe" })).error).toBeDefined();
    cards.length = 0;
    expect((await rpc("shell.launch", ids)).error).toBeDefined();
    expect((await rpc("shell.launch", { cardId: "card" })).error).toBeDefined();
    expect(launchTool).toHaveBeenCalledTimes(1);
    expect(openFolderOrTerminal).toHaveBeenCalledTimes(1);
  });

  it("拒绝附加命令、参数、工作目录、脚本和非本机路径，启动失败返回错误", async () => {
    const { rpc } = await bridge(launchPermissions);
    for (const params of [
      { ...ids, args: "--示例" }, { ...ids, command: "示例" }, { ...ids, workingDir: "C:\\其他" },
      { path: "D:\\示例.cmd" }, { path: "\\\\共享\\示例.exe" }, { path: "relative.exe" },
    ]) {
      expect((await rpc("shell.launch", params)).error).toBeDefined();
    }
    expect(launchTool).not.toHaveBeenCalled();
    vi.mocked(launchTool).mockRejectedValueOnce(new Error("应用不可用"));
    const failed = await rpc("shell.launch", ids);
    expect(failed.error).toBeDefined();
    expect(failed.result).toBeUndefined();
    expect(launchTool).toHaveBeenCalledTimes(1);
  });

  it("搜索只能提交关键词，沙箱无法操作宿主的授权或目录", async () => {
    const params = { target: "workspace.files.query", query: "画板" };
    const denied = await bridge();
    expect((await denied.rpc("fs.read", params)).error).toContain("未授权");
    const { rpc } = await bridge(["fs.read"]);
    for (const target of ["workspace.files.pick", "workspace.files.clear", "workspace.engines.access", "workspace.engines.search"]) {
      expect((await rpc("fs.read", { target, enabled: true })).error).toBeDefined();
    }
    expect((await rpc("fs.read", params)).result).toMatchObject({ items: [] });
    expect(invoke).not.toHaveBeenCalled();
    try {
      setEngine("windows");
      setSearchAccess(layout.pluginId, true);
      vi.mocked(invoke).mockResolvedValueOnce([{ path: "D:\\示例\\画板.lnk", folder: false }]);
      expect((await rpc("fs.read", params)).result).toMatchObject({ items: [{ name: "画板.lnk" }] });
      expect(invoke).toHaveBeenCalledWith("query_workspace_engine", { engine: "windows", query: "画板" });
    } finally {
      setSearchAccess(layout.pluginId, false);
      localStorage.removeItem("td.search.engine.v1");
    }
  });

  it("工作区允许直达本机搜索，其他参数仍走默认设置入口", async () => {
    const { rpc } = await bridge(["workspace.write"]);
    await rpc("workspace.action", { action: "openSettings", page: "search" });
    expect(openSettingsWindow).toHaveBeenLastCalledWith("search");
    await rpc("workspace.action", { action: "openSettings", page: "other" });
    expect(openSettingsWindow).toHaveBeenLastCalledWith();
  });

  it("桌面快捷方式需单独授权，且只响应支持的读取目标", async () => {
    const params = { target: "desktop.shortcuts" };
    const denied = await bridge(launchPermissions);
    expect((await denied.rpc("fs.read", params)).error).toContain("未授权");
    const { rpc } = await bridge(["fs.read"]);
    expect((await rpc("fs.read", { target: "other" })).error).toBeDefined();
    expect(listDesktopShortcuts).not.toHaveBeenCalled();
    const shortcut = { name: "画板", path: "D:\\画板.lnk", kind: "file" };
    vi.mocked(listDesktopShortcuts).mockResolvedValue([{ ...shortcut, scope: "user", modifiedAtMs: 1 }]);
    vi.mocked(resolveShortcutIconSrc).mockReturnValue("示例图标");
    expect((await rpc("fs.read", params)).result).toStrictEqual([{ ...shortcut, scope: "user", iconSrc: "示例图标" }]);
  });

  it("桌面变更仅投影读取白名单和重命名路径，区分空桌面与刷新通知", () => {
    const item = { name: "画板", path: "D:\\画板.lnk", kind: "app" };
    const rename = { oldPath: "D:\\临时.lnk", newPath: item.path, extra: "不应透传" };
    vi.mocked(resolveShortcutIconSrc).mockReturnValue("示例图标");
    expect(workspaceDesktopChange({
      shortcuts: [{ ...item, scope: "user", iconCacheKey: "缓存.png", sizeBytes: 200 }],
      renames: [rename],
    })).toStrictEqual({
      shortcuts: [{ ...item, scope: "user", iconSrc: "示例图标" }],
      renames: [{ oldPath: rename.oldPath, newPath: item.path }],
    });
    expect(workspaceDesktopChange({ shortcuts: [], renames: [] })).toStrictEqual({ shortcuts: [], renames: [] });
    expect(workspaceDesktopChange({ count: 0 })).toStrictEqual({});
  });

  it("无需系统权限可报告命中和保存布局，写入失败时仍读取最后成功的值", async () => {
    const { rpc, report } = await bridge();
    const shapes = [{ kind: "rect", x: 1, y: 1, width: 30, height: 30 }];
    expect((await rpc("hitRegion.setShapes", { shapes })).result).toEqual({ ok: true, count: 1 });
    expect(report).toHaveBeenCalledWith(shapes);
    expect((await rpc("storage.set", { key: "active", value: 2 })).result).toEqual({ ok: true });
    vi.mocked(saveWorkspaceLayoutConfig).mockRejectedValueOnce(new Error("保存失败"));
    expect((await rpc("storage.set", { key: "active", value: 4 })).error).toBeDefined();
    expect((await rpc("storage.get", { key: "active" })).result).toBe(2);
    expect((await rpc("storage.get")).result).toEqual({ active: 2 });
    expect((await rpc("storage.get", { key: "toString" })).result).toBeNull();
  });

  it("occluders 清洗与网格减法镂空在重叠/边界/全遮挡场景下结果准确", () => {
    const clean = sanitizeWorkspaceOccluders(
      [
        { x: -10, y: 20, width: 100, height: 80 },
        { x: 10, y: 10, width: 1, height: 50 },
        { x: 100, y: 100, width: 2000, height: 2000 },
      ],
      800,
      600,
    );
    expect(clean).toEqual([
      { x: 0, y: 20, width: 90, height: 80 },
      { x: 100, y: 100, width: 700, height: 500 },
    ]);
    const slot = { cardId: "c1", x: 100, y: 100, width: 400, height: 300, clipTop: 20, clipBottom: 20 };
    expect(buildSlotClipPath(slot, [])).toBe("inset(20px 0px 20px 0px)");
    expect(buildSlotClipPath(slot, [{ x: 100, y: 100, width: 400, height: 300 }])).toBe("inset(100%)");
    // 两个交叉浮层不应产生反转可见区
    const overlapping = buildSlotClipPath(slot, [
      { x: 150, y: 120, width: 150, height: 150 },
      { x: 200, y: 150, width: 150, height: 150 },
    ]);
    expect(overlapping).toContain('path("');
    expect(overlapping).not.toContain("M100 50H200");
  });

  it("buildWorkspaceCardSummaries 正确推导每张卡片的 preferredWidth / preferredHeight", () => {
    const customPlugin = plugin("pet");
    customPlugin.manifest.contributes.cardTypes = [{
      typeId: "pixel-pet",
      title: "像素小搭子",
      entry: "dist/index.html",
      defaultSize: { width: 280, height: 260 },
    }];
    const cards = [
      { ...container(), id: "c-custom", desktopLayout: { xPct: 0, yPct: 0, width: 320, height: 480 } },
      { id: "c-pet", kind: "plugin", pluginTypeId: "pixel-pet", title: "像素小搭子", hidden: false, items: [],
        desktopLayout: { xPct: 0, yPct: 0, width: 0, height: 0 }, pinnedInDrawer: false, drawerOrder: 0 },
      { id: "c-notes", kind: "notes", title: "随笔", hidden: false, items: [],
        desktopLayout: { xPct: 0, yPct: 0, width: 0, height: 0 }, pinnedInDrawer: false, drawerOrder: 0 },
    ] as CardInstance[];
    const summaries = buildWorkspaceCardSummaries(cards, [customPlugin], []);
    expect(summaries.find(s => s.id === "c-custom")).toMatchObject({ preferredWidth: 320, preferredHeight: 480 });
    expect(summaries.find(s => s.id === "c-pet")).toMatchObject({ preferredWidth: 280, preferredHeight: 260 });
    expect(summaries.find(s => s.id === "c-notes")).toMatchObject({ preferredWidth: 320, preferredHeight: 320 });
  });

  it("sanitizeWorkspaceSlots 仅保留合法序号徽标与 frameless 标记", () => {
    const allowed = new Set(["c1", "c2"]);
    const cleaned = sanitizeWorkspaceSlots(
      [
        { cardId: "c1", x: 10, y: 20, width: 300, height: 200, frameless: true, ordinal: "05" },
        { cardId: "c2", x: 10, y: 20, width: 300, height: 200, ordinal: "bad!" },
      ],
      1280,
      720,
      allowed,
    );
    expect(cleaned).toEqual([
      { cardId: "c1", x: 10, y: 20, width: 300, height: 200, frameless: true, ordinal: "05" },
      { cardId: "c2", x: 10, y: 20, width: 300, height: 200 },
    ]);
  });

  it("sanitizeWorkspaceSlots 在卡片探入/滑出视口上下边缘时保留完整宽高，并丢弃完全离屏槽位", () => {
    const allowed = new Set(["bottom-peek", "top-peek", "off-bottom", "off-top", "off-left", "off-right"]);
    const cleaned = sanitizeWorkspaceSlots(
      [
        { cardId: "bottom-peek", x: 200, y: 597, width: 820, height: 320, clipBottom: 197, frameless: true },
        { cardId: "top-peek", x: 200, y: -150, width: 820, height: 320, clipTop: 150, frameless: true },
        { cardId: "off-bottom", x: 200, y: 720, width: 820, height: 320 },
        { cardId: "off-top", x: 200, y: -320, width: 820, height: 320 },
        { cardId: "off-left", x: -820, y: 100, width: 820, height: 320 },
        { cardId: "off-right", x: 1280, y: 100, width: 820, height: 320 },
      ],
      1280,
      720,
      allowed,
    );
    expect(cleaned).toEqual([
      { cardId: "bottom-peek", x: 200, y: 597, width: 820, height: 320, clipBottom: 197, frameless: true },
      { cardId: "top-peek", x: 200, y: -150, width: 820, height: 320, clipTop: 150, frameless: true },
    ]);
  });

  it("buildWorkspaceCardSummaries 排除已隐藏卡片与仅由胶囊承载的 reminder-board", () => {
    const cards = [
      { ...container(), id: "c-visible", hidden: false },
      { ...container(), id: "c-hidden", hidden: true },
      {
        id: "c-reminder",
        kind: "plugin",
        pluginTypeId: "reminder-board",
        title: "提醒",
        hidden: false,
        items: [],
        desktopLayout: { xPct: 0, yPct: 0, width: 320, height: 288 },
        pinnedInDrawer: false,
        drawerOrder: 0,
      },
    ] as CardInstance[];
    const summaries = buildWorkspaceCardSummaries(cards, [], []);
    expect(summaries.map((s) => s.id)).toEqual(["c-visible"]);
  });

  it("workspace.action 仅允许打开白名单 Windows 系统设置页面", async () => {
    const denied = await bridge([]);
    expect((await denied.rpc("workspace.action", { action: "openWindowsSettings", page: "display" })).error).toContain("未授权");
    const { rpc } = await bridge(["workspace.write"]);
    expect((await rpc("workspace.action", { action: "openWindowsSettings", page: "display" })).result).toEqual({ ok: true });
    expect((await rpc("workspace.action", { action: "openWindowsSettings", page: "personalization" })).result).toEqual({ ok: true });
    expect(openWindowsSettingsPage).toHaveBeenNthCalledWith(1, "display");
    expect(openWindowsSettingsPage).toHaveBeenNthCalledWith(2, "personalization");
    expect((await rpc("workspace.action", { action: "openWindowsSettings", page: "privacy" })).error).toBeDefined();
    expect((await rpc("workspace.action", { action: "openWindowsSettings", page: "ms-settings:display" })).error).toBeDefined();
    expect(openWindowsSettingsPage).toHaveBeenCalledTimes(2);
  });

  it("buildWorkspaceCardSummaries 透传插件 workspaceSize 并回退内置推荐高度，不修改 desktopLayout", () => {
    const cards = [
      {
        id: "c-clip",
        kind: "plugin",
        pluginTypeId: "clipboard-history",
        title: "剪贴板历史",
        hidden: false,
        items: [],
        desktopLayout: { xPct: 0, yPct: 0, width: 368, height: 240 },
        pinnedInDrawer: false,
        drawerOrder: 0,
      },
      {
        id: "c-pet",
        kind: "plugin",
        pluginTypeId: "pixel-buddy",
        title: "像素小搭子",
        hidden: false,
        items: [],
        desktopLayout: { xPct: 0, yPct: 0, width: 368, height: 272 },
        pinnedInDrawer: false,
        drawerOrder: 1,
      },
      {
        id: "c-custom",
        kind: "plugin",
        pluginTypeId: "demo-custom",
        title: "超限插件",
        hidden: false,
        items: [],
        desktopLayout: { xPct: 0, yPct: 0, width: 300, height: 220 },
        pinnedInDrawer: false,
        drawerOrder: 2,
      },
    ] as CardInstance[];
    const fakePlugins = [
      {
        pluginDir: "plugins/pixel-buddy",
        manifest: {
          apiVersion: "1.0",
          id: "custom.pixel-buddy",
          name: "像素小搭子",
          version: "1.1.0",
          permissions: [],
          contributes: {
            cardTypes: [{
              typeId: "pixel-buddy",
              title: "像素小搭子",
              entry: "dist/index.html",
              defaultSize: { width: 288, height: 272 },
              workspaceSize: { preferredHeight: 296, maxHeight: 320 },
            }],
          },
        },
        themes: [],
      },
      {
        pluginDir: "plugins/demo-custom",
        manifest: {
          apiVersion: "1.0",
          id: "demo.custom",
          name: "超限插件",
          version: "1.0.0",
          permissions: [],
          contributes: {
            cardTypes: [{
              typeId: "demo-custom",
              title: "超限插件",
              entry: "dist/index.html",
              defaultSize: { width: 300, height: 220 },
              workspaceSize: { preferredHeight: 9999, maxHeight: 100 },
            }],
          },
        },
        themes: [],
      },
    ] as unknown as LoadedPlugin[];

    const summaries = buildWorkspaceCardSummaries(cards, fakePlugins, []);
    const clip = summaries.find((s) => s.id === "c-clip");
    const pet = summaries.find((s) => s.id === "c-pet");
    const custom = summaries.find((s) => s.id === "c-custom");

    expect(clip).toMatchObject({ preferredHeight: 240, workspacePreferredHeight: 560, workspaceMaxHeight: 720 });
    expect(pet).toMatchObject({ preferredHeight: 272, workspacePreferredHeight: 296, workspaceMaxHeight: 320 });
    expect(custom).toMatchObject({ workspacePreferredHeight: 1400, workspaceMaxHeight: 1400 });
    expect(cards[0].desktopLayout.height).toBe(240);
  });
});
