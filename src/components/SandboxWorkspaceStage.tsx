import { type WheelEvent as ReactWheelEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildPluginContextPayload } from "../shared/pluginBridge";
import { resolveCardPrivacy } from "../shared/cardPrivacy";
import { CardPreviewProvider, SlotHeaderActionContext, SlotHeaderOrdinalContext } from "../shared/cardPreview";
import { sanitizeRelativeHitShapes, type RelativeHitShape } from "../shared/hitShapes";
import { listenDesktopShortcutsChanged, listenEvent, listenPluginsUpdated, readPluginEntry, type LoadedPlugin } from "../shared/ipc";
import type { OrganizerLayout } from "../shared/organizerLayout";
import type { CardInstance, DesktopRect, DockEdge } from "../shared/types";
import { openDeckContextMenu, openNativeShellContextMenu } from "../shared/nativeContextMenu";
import { buildDesktopNewMenuAction } from "../shared/desktopNewMenu";
import { buildPluginContextMenuRequest } from "../shared/pluginUiBridge";
import {
  WORKSPACE_LAYOUT_RESTORED_EVENT,
  WORKSPACE_LAYOUT_RESTORED_KEY,
  parseWorkspaceLayoutRestoredPayload,
} from "../shared/customWorkspaceSnapshot";
import {
  buildSlotClipPath,
  buildWorkspaceCardSummaries,
  buildWorkspaceOrganizerSnapshot,
  createWorkspaceBridge,
  openWorkspaceStore,
  resolveIconDataUrlsCached,
  workspaceDesktopChange,
  type SandboxLayout,
  type WorkspaceCardSlot,
  type WorkspaceOccluder,
  type WorkspaceStore,
} from "../shared/sandboxWorkspace";
import { buildWorkspaceEntries, collectWorkspaceEntryIconKeys, isAllowedSystemIconPath, validWorkspacePath } from "../shared/workspaceEntries";
import { CardContent } from "./CardContent";
import { clearPluginEntryCache } from "./PluginCardHost";
import { useWorkspaceSlotFit } from "./useWorkspaceSlotFit";
import { watchSearchSettings } from "../shared/workspaceFileSearch";

interface Props {
  layout: SandboxLayout;
  cards: CardInstance[];
  plugins: LoadedPlugin[];
  enabledPluginIds: string[];
  width: number;
  height: number;
  dockEdge: DockEdge;
  themeTokens: Record<string, string>;
  layoutLocked: boolean;
  singleClickOpen?: boolean;
  visible: boolean;
  onHitChange: (id: string, shapes: RelativeHitShape[], interactiveShapes?: RelativeHitShape[]) => void;
  onFailure: (reason: string) => void;
  onSelectTheme?: (themeId: string) => void;
  onOpenGallery?: () => void;
  onUpdateCard?: (next: CardInstance) => void;
  onUpdateLayout?: (cardId: string, layout: DesktopRect, persist: boolean) => void;
  onDeleteCard?: (cardId: string) => void;
  onUpdateOrganizer?: (nextLayout: OrganizerLayout) => void;
  onRevealCard?: (cardId: string) => void;
  onAddContainerItem?: (cardId: string, path: string, title?: string, folder?: boolean) => void;
  onRemoveContainerItem?: (cardId: string, itemId: string) => void;
  onSetDesktopIconsHidden?: (hidden: boolean) => void;
}

const READY_TIMEOUT = 10000;
const HIT_INTERVAL = 100;
const KEEP_ALIVE_LIMIT = 5;
const MAX_ICON_DATA_URLS = 256;
const SCROLL_WILL_CHANGE_IDLE_MS = 900;

/** 轻量双 32 位哈希（FNV-1a + DJB2）加长度，避免在 ref 中常驻大体积 HTML / base64 字符串。 */
function fastTextHash(text: string): string {
  let fnv = 0x811c9dc5;
  let djb = 5381;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    fnv ^= ch;
    fnv = Math.imul(fnv, 0x01000193);
    djb = Math.imul(djb, 33) ^ ch;
  }
  return `${text.length}:${(fnv >>> 0).toString(36)}:${(djb >>> 0).toString(36)}`;
}

/** 递归计算上下文结构签名：长字符串（如 base64 图标）直接哈希，不生成整份 JSON 副本。 */
function hashContextValue(value: unknown, hasher: { h1: number; h2: number }): void {
  const mix = (str: string) => {
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      hasher.h1 ^= ch;
      hasher.h1 = Math.imul(hasher.h1, 0x01000193);
      hasher.h2 = Math.imul(hasher.h2, 33) ^ ch;
    }
    hasher.h1 ^= 0;
    hasher.h1 = Math.imul(hasher.h1, 0x01000193);
  };
  if (value === null) {
    mix("N");
    return;
  }
  const type = typeof value;
  if (type === "undefined") {
    mix("U");
    return;
  }
  if (type === "boolean") {
    mix(value ? "T" : "F");
    return;
  }
  if (type === "number") {
    mix(`#${value}`);
    return;
  }
  if (type === "string") {
    const s = value as string;
    mix(s.length > 64 ? `S${fastTextHash(s)}` : `s${s.length}:${s}`);
    return;
  }
  if (Array.isArray(value)) {
    mix(`[${value.length}`);
    for (let i = 0; i < value.length; i++) {
      hashContextValue(value[i], hasher);
    }
    mix("]");
    return;
  }
  if (type === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    mix(`{${keys.length}`);
    for (const k of keys) {
      if (rec[k] === undefined) continue;
      mix(`k${k.length}:${k}`);
      hashContextValue(rec[k], hasher);
    }
    mix("}");
    return;
  }
  mix(`?${type}`);
}

function computeContextSignature(value: unknown): string {
  const hasher = { h1: 0x811c9dc5, h2: 5381 };
  hashContextValue(value, hasher);
  return `${(hasher.h1 >>> 0).toString(36)}:${(hasher.h2 >>> 0).toString(36)}`;
}

/** 限制图标 dataURL 缓存上限：优先淘汰非当前活跃集合中的最早条目，避免长期运行后无限膨胀。 */
function pruneIconCache(cache: Map<string, string>, keepKeys: ReadonlySet<string>): void {
  if (cache.size <= MAX_ICON_DATA_URLS) return;
  for (const key of cache.keys()) {
    if (cache.size <= MAX_ICON_DATA_URLS) break;
    if (!keepKeys.has(key)) {
      cache.delete(key);
    }
  }
  while (cache.size > MAX_ICON_DATA_URLS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 直接使用桌面视口作为 L0 工作区舞台容器，并在方案 A 槽位上用宿主 React 原生合成真实卡片。 */
export function SandboxWorkspaceStage(props: Props) {
  const {
    layout, cards, plugins, enabledPluginIds, width, height,
    themeTokens, dockEdge, singleClickOpen = false, visible, onHitChange,
  } = props;
  const id = "workspace:" + layout.key;
  const frame = useRef<HTMLIFrameElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const [loaded, setLoaded] = useState<{ id: string; token: number; html: string } | null>(null);
  const loadedRef = useRef<{ id: string; token: number; hash: string } | null>(null);
  loadedRef.current = loaded ? { id: loaded.id, token: loaded.token, hash: fastTextHash(loaded.html) } : null;
  const scrollLayerTimerRef = useRef<number | undefined>(undefined);
  const slotsScrollingRef = useRef(false);
  const [reloadToken, setReloadToken] = useState(0);
  const activeSource =
    loaded && loaded.id === id && loaded.token === reloadToken ? loaded.html : undefined;
  const [slots, setSlots] = useState<WorkspaceCardSlot[]>([]);
  const [occluders, setOccluders] = useState<WorkspaceOccluder[]>([]);
  const occludersRef = useRef<WorkspaceOccluder[]>([]);
  occludersRef.current = occluders;
  const slotsRef = useRef<WorkspaceCardSlot[]>([]);
  slotsRef.current = slots;
  const slotElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const liveSlotPosRef = useRef<Map<string, { x: number; y: number; clipTop?: number; clipBottom?: number }>>(new Map());
  const config = useRef<WorkspaceStore | null>(null);
  const iconDataUrls = useRef<Map<string, string>>(new Map());
  const regions = useRef<RelativeHitShape[]>([]);
  const interactiveRegions = useRef<RelativeHitShape[] | undefined>(undefined);
  const lastContext = useRef<{ signature: string; state: object } | null>(null);
  const canReadDesktop = layout.permissions.includes("fs.read");
  const canReadWorkspace = layout.permissions.includes("workspace.read");
  useEffect(() => {
    if (!canReadDesktop) return;
    return watchSearchSettings(layout.pluginId, () => {
      frame.current?.contentWindow?.postMessage({
        type: "td-host-event", pluginId: layout.pluginId, event: "workspace.searchChanged",
      }, "*");
    });
  }, [layout.pluginId, canReadDesktop]);
  const entries = useMemo(
    () => (canReadWorkspace ? buildWorkspaceEntries(cards) : undefined),
    [cards, canReadWorkspace],
  );
  const entryIconKeys = useMemo(
    () => (canReadWorkspace ? collectWorkspaceEntryIconKeys(cards) : undefined),
    [cards, canReadWorkspace],
  );
  const [iconCacheVersion, setIconCacheVersion] = useState(0);
  const clearSlotsWillChange = useCallback(() => {
    scrollLayerTimerRef.current = undefined;
    slotsScrollingRef.current = false;
    for (const el of slotElsRef.current.values()) {
      if (el.style.willChange) el.style.willChange = "";
    }
  }, []);

  const markSlotsScrolling = useCallback(() => {
    if (!slotsScrollingRef.current) {
      slotsScrollingRef.current = true;
      for (const el of slotElsRef.current.values()) {
        if (el.dataset.workspaceSlotActive === "true" && el.dataset.workspaceSlotFrameless === "true") {
          el.style.willChange = "transform";
        }
      }
    }
    if (scrollLayerTimerRef.current !== undefined) {
      window.clearTimeout(scrollLayerTimerRef.current);
    }
    scrollLayerTimerRef.current = window.setTimeout(clearSlotsWillChange, SCROLL_WILL_CHANGE_IDLE_MS);
  }, [clearSlotsWillChange]);

  useEffect(() => () => {
    if (scrollLayerTimerRef.current !== undefined) {
      window.clearTimeout(scrollLayerTimerRef.current);
      scrollLayerTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => {
    if (!entryIconKeys?.size) return;
    const before = iconDataUrls.current.size;
    let cancelled = false;
    void resolveIconDataUrlsCached([...entryIconKeys.values()], iconDataUrls.current).then(() => {
      const keep = new Set([...entryIconKeys.values()].map(k => k.trim()).filter(Boolean));
      pruneIconCache(iconDataUrls.current, keep);
      if (!cancelled && iconDataUrls.current.size !== before) {
        setIconCacheVersion(v => v + 1);
      }
    });
  return () => { cancelled = true; };
  }, [entryIconKeys]);
  const enrichedEntries = useMemo(() => {
    if (!entries) return undefined;
    const cache = iconDataUrls.current;
    return entries.map(entry => ({
      id: entry.id,
      title: entry.title,
      items: entry.items.map(item => {
        const iconKey = entryIconKeys?.get(`${entry.id}\0${item.id}`);
        const iconSrc = iconKey ? cache.get(iconKey) : undefined;
        return iconSrc ? { ...item, iconSrc } : item;
      }),
    }));
  }, [entries, entryIconKeys, iconCacheVersion]);
  const cardSummaries = useMemo(
    () => (canReadWorkspace ? buildWorkspaceCardSummaries(cards, plugins, layout.replaces) : undefined),
    [cards, plugins, layout.replaces, canReadWorkspace],
  );
  const organizerSnapshot = useMemo(
    () =>
      canReadWorkspace && layout.replaces.includes("desktop-organizer")
        ? buildWorkspaceOrganizerSnapshot(cards)
        : undefined,
    [cards, layout.replaces, canReadWorkspace],
  );

  const overlayModeRef = useRef<"none" | "manual" | "cardPeek">("none");
  const send = useCallback((initial = false) => {
    if (!frame.current?.contentWindow || !config.current) return;
    const previous = lastContext.current;
    if (!initial && !previous) return;
    const state = config.current.get();
    const context = {
      ...buildPluginContextPayload("desktop", dockEdge, { width, height }, themeTokens, {}),
      workspace: {
        apiVersion: 1,
        layoutId: layout.layoutId,
        variant: layout.variant,
        options: layout.options,
        visible: visible && !document.hidden,
        singleClickOpen: singleClickOpen === true,
        overlayMode: overlayModeRef.current,
        entries: enrichedEntries,
        cards: cardSummaries,
        organizer: organizerSnapshot,
      },
    };
    const signature = computeContextSignature(context);
    if (!initial && previous?.signature === signature && previous.state === state) return;
    frame.current.contentWindow.postMessage({ ...context, config: state }, "*");
    lastContext.current = { signature, state };
  }, [layout, dockEdge, width, height, themeTokens, visible, singleClickOpen, enrichedEntries, cardSummaries, organizerSnapshot]);

  useEffect(() => {
    send();
    const onVisibility = () => send();
    document.addEventListener("visibilitychange", onVisibility);
  return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [send]);

  // 与 iframe 生命周期绑定，切换可见性、主题令牌或卡片时不重订阅。
  useEffect(() => {
    if (!canReadDesktop) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenDesktopShortcutsChanged(payload => {
      if (disposed || !lastContext.current) return;
      const sendChange = () => {
        if (disposed || !lastContext.current) return;
        frame.current?.contentWindow?.postMessage({
          type: "td-host-event", pluginId: layout.pluginId, event: "desktop.shortcutsChanged",
          payload: workspaceDesktopChange(payload, iconDataUrls.current),
        }, "*");
      };
      if (payload && "shortcuts" in payload && Array.isArray(payload.shortcuts)) {
        const keys = payload.shortcuts.map(i => i.iconCacheKey);
        const missing = keys.some(k => k && !iconDataUrls.current.has(k.trim()));
        if (missing) {
          void resolveIconDataUrlsCached(keys, iconDataUrls.current).finally(sendChange);
          return;
        }
      }
      sendChange();
    }).then(stop => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {
      // 订阅不可用时仍可由插件主动读取桌面，无须卸载整个工作区。
    });
  return () => {
      disposed = true;
      unlisten?.();
    };
  }, [id, layout.pluginId, canReadDesktop]);

  // 同步宿主覆盖态（none / manual / cardPeek）与桌面图标显隐变更给沙箱，避免 Esc 与开关状态脱节
  useEffect(() => {
    let disposed = false;
    const pushOverlay = (mode: "none" | "manual" | "cardPeek") => {
      overlayModeRef.current = mode;
      if (disposed || !lastContext.current) return;
      frame.current?.contentWindow?.postMessage(
        {
          type: "td-host-event",
          pluginId: layout.pluginId,
          event: "workspace.overlayChanged",
          payload: { mode },
        },
        "*",
      );
    };
    const unlistenOverlay = listenEvent("desktop:overlay-mode-changed", (mode) => {
      pushOverlay(mode);
    }).catch(() => () => {});
    const unlistenOverlayLegacy = listenEvent("desktop:overlay-changed", (enabled) => {
      if (!enabled) {
        pushOverlay("none");
      } else if (overlayModeRef.current === "none") {
        pushOverlay("manual");
      }
    }).catch(() => () => {});
    const unlistenIcons = listenEvent("desktop:icons-visibility-changed", (payload) => {
      if (disposed || !lastContext.current) return;
      frame.current?.contentWindow?.postMessage(
        {
          type: "td-host-event",
          pluginId: layout.pluginId,
          event: "desktop.iconsVisibilityChanged",
          payload,
        },
        "*",
      );
    }).catch(() => () => {});
    return () => {
      disposed = true;
      void unlistenOverlay.then((fn) => fn()).catch(() => {});
      void unlistenOverlayLegacy.then((fn) => fn()).catch(() => {});
      void unlistenIcons.then((fn) => fn()).catch(() => {});
    };
  }, [layout.pluginId]);

  useEffect(() => {
    if (visible && interactiveRegions.current !== undefined) {
      onHitChange(id, regions.current, interactiveRegions.current);
    } else {
      onHitChange(id, visible ? regions.current : []);
    }
  return () => onHitChange(id, []);
  }, [id, visible, onHitChange]);

  // 工作区可见时接管宿主窗口 Ctrl+F（跳过输入区），避免弹出 WebView2 原生查找条并通知工作区打开快捷搜索。
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "f") return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable
      ) {
        return;
      }
      event.preventDefault();
      frame.current?.contentWindow?.postMessage(
        {
          type: "td-host-event",
          pluginId: layout.pluginId,
          event: "workspace.openSearch",
          payload: {},
        },
        "*",
      );
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [visible, layout.pluginId]);

  // 托盘「重载插件」或插件市场更新触发时：清理卡片插件入口缓存，
  // 仅当当前工作区自身入口 HTML 实际变化时才重载舞台（更新其他卡片插件时不闪烁、不卸载骰子）。
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void listenPluginsUpdated(() => {
      if (disposed) return;
      clearPluginEntryCache();
      const current = latest.current.layout;
      const expectedHash = loadedRef.current?.id === id ? loadedRef.current.hash : undefined;
      void readPluginEntry(current.pluginId, current.entry)
        .then((nextHtml) => {
          if (disposed || !nextHtml.trim()) return;
          if (expectedHash !== undefined && fastTextHash(nextHtml) === expectedHash) return;
          cachedSlotOrderRef.current = [];
          cachedSlotMetaRef.current.clear();
          liveSlotPosRef.current.clear();
          setReloadToken(v => v + 1);
        })
        .catch(() => {
          // 读取失败时保留当前正常运行的舞台，避免误杀回退桌面。
        });
    }).then(fn => {
      if (disposed) fn();
      else stop = fn;
    }).catch(() => {});
  return () => {
      disposed = true;
      stop?.();
    };
  }, [id]);

  // 布局历史恢复后接收跨窗口/同窗口通知，重新挂载并读取恢复后的工作区配置。
  useEffect(() => {
    const maybeReload = (raw: string | null) => {
      const payload = parseWorkspaceLayoutRestoredPayload(raw);
      if (!payload) return;
      if (payload.pluginId !== layout.pluginId || payload.layoutId !== layout.layoutId) return;
      cachedSlotOrderRef.current = [];
      cachedSlotMetaRef.current.clear();
      lastContext.current = null;
      setReloadToken(v => v + 1);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== WORKSPACE_LAYOUT_RESTORED_KEY) return;
      maybeReload(event.newValue);
    };
    const onLocalRestore = () => {
      try {
        maybeReload(window.localStorage.getItem(WORKSPACE_LAYOUT_RESTORED_KEY));
      } catch {
        // 忽略 localStorage 读取异常
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(WORKSPACE_LAYOUT_RESTORED_EVENT, onLocalRestore);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(WORKSPACE_LAYOUT_RESTORED_EVENT, onLocalRestore);
    };
  }, [layout.pluginId, layout.layoutId]);

  useEffect(() => {
    const current = latest.current.layout;
    let disposed = false;
    let timer: number | undefined;
    let previous = -Infinity;
    let lastShapes = "";
    let receive: ((event: MessageEvent) => void) | undefined;
    const fail = () => {
      if (!disposed) latest.current.onFailure("工作区无法加载，已显示原桌面。请检查插件及布局配置。");
    };
    const deadline = window.setTimeout(fail, READY_TIMEOUT);
    const flush = () => {
      timer = undefined;
      if (disposed || !latest.current.visible) return;
      previous = performance.now();
      if (interactiveRegions.current !== undefined) {
        latest.current.onHitChange(id, regions.current, interactiveRegions.current);
      } else {
        latest.current.onHitChange(id, regions.current);
      }
    };
    const report = (raw: unknown, rawInteractive?: unknown) => {
      if (disposed) return 0;
      const { width: w, height: h } = latest.current;
      const next = sanitizeRelativeHitShapes(raw, w, h);
      if (!next.length) throw new Error("布局至少需要一个有效的命中区域");
      const nextInteractive =
        rawInteractive !== undefined
          ? sanitizeRelativeHitShapes(rawInteractive, w, h)
          : undefined;
      window.clearTimeout(deadline);
      const signature = JSON.stringify([next, nextInteractive ?? null]);
      if (signature === lastShapes) return next.length;
      lastShapes = signature;
      regions.current = next;
      interactiveRegions.current = nextInteractive;
      const delay = HIT_INTERVAL - (performance.now() - previous);
      if (timer === undefined) {
        if (delay <= 0) flush();
        else timer = window.setTimeout(flush, delay);
      }
      return next.length;
    };
    void Promise.all([readPluginEntry(current.pluginId, current.entry), openWorkspaceStore(current)])
      .then(([html, store]) => {
        if (disposed) return;
        if (!html.trim()) throw new Error("布局入口为空");
        config.current = store;
        const bridge = createWorkspaceBridge(
          current,
          store,
          () => latest.current.cards,
          report,
          {
            onSelectTheme: (themeId) => latest.current.onSelectTheme?.(themeId),
            onSetSlots: (next, nextOccluders) => {
              if (!disposed) {
                for (const s of next) {
                  liveSlotPosRef.current.set(s.cardId, {
                    x: s.x,
                    y: s.y,
                    ...(s.clipTop ? { clipTop: s.clipTop } : {}),
                    ...(s.clipBottom ? { clipBottom: s.clipBottom } : {}),
                  });
                }
                setSlots(next);
                setOccluders(nextOccluders);
              }
            },
            onOpenGallery: () => latest.current.onOpenGallery?.(),
            onUpdateOrganizer: (next) => latest.current.onUpdateOrganizer?.(next),
            onRequestDeleteCard: (cardId) => latest.current.onDeleteCard?.(cardId),
            onRevealCard: (cardId) => latest.current.onRevealCard?.(cardId),
            onAddContainerItem: (cardId, path, title, folder) =>
              latest.current.onAddContainerItem?.(cardId, path, title, folder),
            onRemoveContainerItem: (cardId, itemId) =>
              latest.current.onRemoveContainerItem?.(cardId, itemId),
            onSetDesktopIconsHidden: (hidden) =>
              latest.current.onSetDesktopIconsHidden?.(hidden),
            onContextMenu: async (params) => {
              const target = frame.current?.contentWindow;
              const rect = frame.current?.getBoundingClientRect() ?? null;
              const requestId =
                typeof params.requestId === "string" ? params.requestId.slice(0, 64) : undefined;
              const localX =
                typeof params.x === "number" && Number.isFinite(params.x) ? params.x : 0;
              const localY =
                typeof params.y === "number" && Number.isFinite(params.y) ? params.y : 0;
              const screenX = (rect?.left ?? 0) + localX;
              const screenY = (rect?.top ?? 0) + localY;
              const postEvent = (event: string, payload: Record<string, unknown>) => {
                target?.postMessage(
                  { type: "td-host-event", pluginId: current.pluginId, event, payload },
                  "*",
                );
              };

              if (params.kind === "local-path") {
                if (isAllowedSystemIconPath(params.path)) {
                  const systemPath = params.path;
                  const title =
                    typeof params.title === "string" && params.title.trim()
                      ? params.title.trim().slice(0, 120)
                      : "系统图标";
                  if (params.shiftKey === true) {
                    void openNativeShellContextMenu(systemPath, { extended: true }).then((res) => {
                      if (res.invoked) {
                        postEvent("workspace.contextMenuResult", { requestId, action: "opened" });
                      }
                    }).catch(() => {});
                    return { ok: true };
                  }
                  openDeckContextMenu({
                    kind: "custom",
                    title,
                    subtitle: "Windows 系统应用",
                    badge: "SYS",
                    iconKind: "folder",
                    x: screenX,
                    y: screenY,
                    actions: [
                      {
                        id: "system-open",
                        label: "打开",
                        shortcut: "Enter",
                        icon: "open",
                        primary: true,
                        onSelect: () => {
                          postEvent("workspace.contextMenuResult", { requestId, action: "open" });
                        },
                      },
                      {
                        id: "system-native-menu",
                        label: "系统原生菜单（属性 / 管理）",
                        shortcut: "Shift+右键",
                        icon: "shield",
                        onSelect: async () => {
                          try {
                            const res = await openNativeShellContextMenu(systemPath, {
                              extended: false,
                            });
                            if (res.invoked) {
                              postEvent("workspace.contextMenuResult", { requestId, action: "opened" });
                            }
                          } catch {
                            // 忽略系统菜单异常，避免影响沙箱舞台
                          }
                        },
                      },
                    ],
                  });
                  return { ok: true };
                }
                const isDir = params.isDir === true;
                if (!validWorkspacePath(params.path, isDir)) {
                  throw new Error("无效或不允许的本机路径");
                }
                const title =
                  typeof params.title === "string" && params.title.trim()
                    ? params.title.trim().slice(0, 120)
                    : undefined;
                const allowRemove = params.allowRemove !== false;
                openDeckContextMenu({
                  kind: "local-path",
                  path: params.path,
                  isDir,
                  title,
                  x: screenX,
                  y: screenY,
                  shiftKey: params.shiftKey === true,
                  onRemove: allowRemove
                    ? () => postEvent("workspace.contextMenuResult", { requestId, action: "removed" })
                    : undefined,
                  onRenamed: (res) => {
                    postEvent("workspace.contextMenuResult", {
                      requestId,
                      action: "renamed",
                      newPath: res.newPath,
                      newName: res.newName,
                    });
                  },
                  onExecuted: (action) => {
                    if (action) {
                      postEvent("workspace.contextMenuResult", { requestId, action });
                    }
                  },
                });
                return { ok: true };
              }

              const request = buildPluginContextMenuRequest(
                params,
                rect,
                (actionId) =>
                  postEvent("workspace.contextMenuAction", { requestId, actionId }),
                () => {},
              );
              const rawActions = Array.isArray(params.actions) ? params.actions : [];
              const desktopNewRaw = rawActions.find(
                (item) =>
                  item &&
                  typeof item === "object" &&
                  !Array.isArray(item) &&
                  (item as { builtin?: unknown }).builtin === "desktop-new" &&
                  typeof (item as { id?: unknown }).id === "string",
              ) as { id: string; label?: unknown; group?: unknown } | undefined;
              if (desktopNewRaw && current.replaces.includes("desktop-organizer")) {
                const desktopNewAction = await buildDesktopNewMenuAction({
                  id: desktopNewRaw.id,
                  label:
                    typeof desktopNewRaw.label === "string" && desktopNewRaw.label.trim()
                      ? desktopNewRaw.label.trim().slice(0, 40)
                      : "新建",
                  group:
                    typeof desktopNewRaw.group === "string" && desktopNewRaw.group.trim()
                      ? desktopNewRaw.group.trim().slice(0, 32)
                      : undefined,
                  onCreated: (created) => {
                    postEvent("workspace.contextMenuResult", {
                      requestId,
                      action: "created",
                      item: created,
                    });
                  },
                });
                const idx = request.actions.findIndex((a) => a.id === desktopNewRaw.id);
                if (idx >= 0) {
                  request.actions[idx] = desktopNewAction;
                } else {
                  request.actions.push(desktopNewAction);
                }
              }
              openDeckContextMenu(request);
              return { ok: true };
            },
          },
          () => ({ width: latest.current.width, height: latest.current.height }),
        );
        receive = event => {
          const target = frame.current?.contentWindow;
          if (!target || event.source !== target || event.origin !== "null") return;
          if (event.data?.type === "td-workspace-error") { fail(); return; }
          if (event.data?.type === "td-workspace-slot-positions") {
            const list = event.data.positions;
            if (!Array.isArray(list)) return;
            const currentSlots = slotsRef.current;
            const currentOccluders = occludersRef.current;
            const vpW = latest.current.width;
            const vpH = latest.current.height;
            const byId = new Map(currentSlots.map(s => [s.cardId, s]));
            for (const item of list) {
              if (!item || typeof item !== "object") continue;
              const cardId = (item as { cardId?: unknown }).cardId;
              if (typeof cardId !== "string") continue;
              const slot = byId.get(cardId);
              const el = slotElsRef.current.get(cardId);
              if (!slot || !el) continue;
              const rawX = (item as { x?: unknown }).x;
              const rawY = (item as { y?: unknown }).y;
              if (typeof rawX !== "number" || !Number.isFinite(rawX) || typeof rawY !== "number" || !Number.isFinite(rawY)) continue;
              const x = Math.max(-vpW, Math.min(vpW * 2, rawX));
              const y = Math.max(-vpH * 2, Math.min(vpH * 2, rawY));
              const rawTop = (item as { clipTop?: unknown }).clipTop;
              const rawBottom = (item as { clipBottom?: unknown }).clipBottom;
              const clipTop = typeof rawTop === "number" && Number.isFinite(rawTop) && rawTop > 0 ? Math.min(slot.height, rawTop) : undefined;
              const clipBottom = typeof rawBottom === "number" && Number.isFinite(rawBottom) && rawBottom > 0 ? Math.min(slot.height, rawBottom) : undefined;
              liveSlotPosRef.current.set(cardId, { x, y, clipTop, clipBottom });
              markSlotsScrolling();
              el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
              const nextClip = buildSlotClipPath({ ...slot, x, y, clipTop, clipBottom }, currentOccluders);
              el.style.clipPath = nextClip ?? "";
            }
            return;
          }
          void bridge.handleMessageEvent(event, target);
        };
        window.addEventListener("message", receive);
        setLoaded({ id, token: reloadToken, html });
      }).catch(fail);
  return () => {
      disposed = true;
      config.current = null;
      lastContext.current = null;
      regions.current = [];
      setSlots([]);
      setOccluders([]);
      liveSlotPosRef.current.clear();
      window.clearTimeout(deadline);
      window.clearTimeout(timer);
      if (receive) window.removeEventListener("message", receive);
    };
  }, [id, reloadToken]);

  const cachedSlotOrderRef = useRef<string[]>([]);
  const cachedSlotMetaRef = useRef<Map<string, WorkspaceCardSlot>>(new Map());

  // 舞台隐藏时释放槽位热缓存索引与临时坐标映射，避免后台驻留旧引用。
  useEffect(() => {
    if (visible) return;
    cachedSlotOrderRef.current = [];
    cachedSlotMetaRef.current.clear();
    liveSlotPosRef.current.clear();
    clearSlotsWillChange();
  }, [visible, clearSlotsWillChange]);

  // 槽位只渲染在宿主 React 树中，确保隐私锁、邮箱、保险箱与消息总线 100% 沿用原生保护；
  // 对最近访问的非私密卡片保留 LRU 热缓存（切走隐藏不卸载），消除剪贴板/Todo 等插件卡反复冷启动。
  const renderedSlots = useMemo(() => {
    if (!visible) return [];
    const byId = new Map(cards.map(c => [c.id, c]));
    const activeIds = new Set(slots.map(s => s.cardId));
    const order = cachedSlotOrderRef.current.filter(cid => {
      const card = byId.get(cid);
      if (!card) {
        cachedSlotMetaRef.current.delete(cid);
        liveSlotPosRef.current.delete(cid);
        return false;
      }
      if (resolveCardPrivacy(card, plugins)) {
        cachedSlotMetaRef.current.delete(cid);
        liveSlotPosRef.current.delete(cid);
        return false;
      }
      return !activeIds.has(cid);
    });
    for (const slot of slots) {
      const card = byId.get(slot.cardId);
      if (!card || resolveCardPrivacy(card, plugins)) continue;
      cachedSlotMetaRef.current.set(slot.cardId, slot);
      order.push(slot.cardId);
    }
    const maxKept = Math.max(KEEP_ALIVE_LIMIT, slots.length);
    while (order.length > maxKept) {
      const evicted = order.shift();
      if (evicted && !activeIds.has(evicted)) {
        cachedSlotMetaRef.current.delete(evicted);
        liveSlotPosRef.current.delete(evicted);
      }
    }
    cachedSlotOrderRef.current = order;

    const list: Array<{ slot: WorkspaceCardSlot; card: CardInstance; active: boolean }> = [];
    for (const slot of slots) {
      const card = byId.get(slot.cardId);
      if (card) list.push({ slot, card, active: true });
    }
    for (const cid of order) {
      if (activeIds.has(cid)) continue;
      const card = byId.get(cid);
      const cachedSlot = cachedSlotMetaRef.current.get(cid);
      if (card && cachedSlot) {
        list.push({ slot: cachedSlot, card, active: false });
      }
    }
    // 按 cardId 固定 DOM 顺序，防止切回已缓存卡片时 Chromium 移动 iframe 节点触发重载。
    list.sort((a, b) => a.card.id.localeCompare(b.card.id));
    return list;
  }, [visible, slots, cards, plugins]);
  useWorkspaceSlotFit(renderedSlots, slotElsRef, frame, layout.pluginId, plugins, canReadWorkspace);

  const handleSlotWheel = useCallback((e: ReactWheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || Math.abs(e.deltaY) < 0.5) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    // 若卡片内部存在尚可继续沿当前方向滚动的容器，优先让卡片自身滚动；
    // 无溢出或已触达顶/底边界时，将滚轮转发回沙箱工作区的外层列表（解决跨 iframe 无法 scroll chaining）。
    const wrapper = e.currentTarget;
    let node = e.target as HTMLElement | null;
    while (node && node !== wrapper) {
      const style = window.getComputedStyle(node);
      const canScrollY =
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        node.scrollHeight > node.clientHeight + 1;
      if (canScrollY) {
        const goingDown = e.deltaY > 0;
        const canMove = goingDown
          ? node.scrollTop + node.clientHeight < node.scrollHeight - 1
          : node.scrollTop > 1;
        if (canMove) {
          return;
        }
      }
      node = node.parentElement;
    }
    markSlotsScrolling();
    frame.current?.contentWindow?.postMessage(
      {
        type: "td-host-event",
        pluginId: layout.pluginId,
        event: "workspace.wheel",
        payload: {
          deltaY: e.deltaY,
          deltaX: e.deltaX,
          deltaMode: e.deltaMode,
        },
      },
      "*",
    );
  }, [layout.pluginId, markSlotsScrolling]);

  return (
    <>
      <section
        hidden={!visible}
        data-hit-region={visible ? "shaped-card" : undefined}
        data-card-id={id}
        data-td-hit-shape="custom"
        className="fixed inset-0 z-10"
      >
        {activeSource && <iframe
          key={`${id}:${reloadToken}`}
          ref={frame}
          title="主题工作区"
          sandbox="allow-scripts"
          className="block h-full w-full border-0 bg-transparent"
          srcDoc={activeSource}
          onLoad={() => send(true)}
        />}
      </section>
      {renderedSlots.map(({ slot, card, active }) => {
        const live = liveSlotPosRef.current.get(slot.cardId);
        const renderX = active ? (live?.x ?? slot.x) : 0;
        const renderY = active ? (live?.y ?? slot.y) : 0;
        const renderClipTop = active ? (live ? live.clipTop : slot.clipTop) : undefined;
        const renderClipBottom = active ? (live ? live.clipBottom : slot.clipBottom) : undefined;
        const clipPath = active
          ? buildSlotClipPath({ ...slot, x: renderX, y: renderY, clipTop: renderClipTop, clipBottom: renderClipBottom }, occluders)
          : "inset(100%)";
        // 归一化槽位内坐标，避免 CardShell 继续读取原经典桌面的 desktopLayout 偏移到屏幕右侧边缘。
        const slottedCard: CardInstance = {
          ...card,
          collapsed: false,
          hidden: false,
          desktopLayout: {
            xPct: 0,
            yPct: 0,
            canvasY: 0,
            page: 0,
            width: Math.round(slot.width),
            height: Math.round(slot.height),
          },
        };
        const slotHeaderAction =
          active && typeof slot.expanded === "boolean" ? (
            <button
              type="button"
              data-testid={`workspace-slot-expand-${slot.cardId}`}
              title={slot.expanded ? "还原到默认高度" : "放大显示此卡片"}
              aria-label={slot.expanded ? "还原到默认高度" : "放大显示此卡片"}
              onClick={(e) => {
                e.stopPropagation();
                frame.current?.contentWindow?.postMessage(
                  {
                    type: "td-host-event",
                    pluginId: layout.pluginId,
                    event: "workspace.toggleExpandCard",
                    payload: { cardId: slot.cardId },
                  },
                  "*",
                );
              }}
              className="h-6 px-2 rounded-lg flex items-center justify-center text-[0.6875rem] font-medium whitespace-nowrap td-surface-hover hover:td-surface-hover text-[var(--td-text-primary)]"
            >
              {slot.expanded ? "还原" : "放大"}
            </button>
          ) : null;
  return (
          <div
            key={slot.cardId}
            ref={(el) => {
              if (el) slotElsRef.current.set(slot.cardId, el);
              else slotElsRef.current.delete(slot.cardId);
            }}
            aria-hidden={active ? undefined : true}
            data-hit-region={active ? "card" : undefined}
            data-workspace-slot-id={slot.cardId}
            data-workspace-slot-active={active ? "true" : "false"}
            data-workspace-slot-frameless={slot.frameless ? "true" : undefined}
            data-workspace-slot-palette={typeof layout.options?.palette === "string" ? layout.options.palette : "amber"}
            data-workspace-slot-ordinal={slot.ordinal}
            onWheel={active ? handleSlotWheel : undefined}
            className={
              slot.frameless
                ? "fixed left-0 top-0 z-20 flex flex-col overflow-hidden bg-transparent"
                : "fixed left-0 top-0 z-20 flex flex-col overflow-hidden rounded-2xl border td-border-soft td-surface shadow-xl"
            }
            style={{
              transform: `translate3d(${renderX}px, ${renderY}px, 0)`,
              width: slot.width,
              height: slot.height,
              clipPath,
              visibility: active ? "visible" : "hidden",
              pointerEvents: active ? "auto" : "none",
            }}
          >
            <div className="relative h-full w-full min-h-0 min-w-0">
              <CardPreviewProvider value={{ embedded: true, interactive: true }}>
                <SlotHeaderOrdinalContext.Provider value={slot.ordinal}>
                  <SlotHeaderActionContext.Provider value={slotHeaderAction}>
                    <CardContent
                      card={slottedCard}
                      plugins={plugins}
                      enabledPluginIds={enabledPluginIds}
                      dockEdge={dockEdge}
                      themeTokens={themeTokens}
                      layoutLocked={true}
                      singleClickOpen={singleClickOpen}
                      onUpdateCard={(updated) =>
                        latest.current.onUpdateCard?.({
                          ...updated,
                          desktopLayout: card.desktopLayout,
                        })
                      }
                      onUpdateLayout={(cardId, nextLayout, persist) =>
                        latest.current.onUpdateLayout?.(cardId, nextLayout, persist)
                      }
                      onDeleteCard={(cardId) => latest.current.onDeleteCard?.(cardId)}
                    />
                  </SlotHeaderActionContext.Provider>
                </SlotHeaderOrdinalContext.Provider>
              </CardPreviewProvider>
            </div>
          </div>
        );
      })}
    </>
  );
}
