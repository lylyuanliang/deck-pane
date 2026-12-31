import { CORE_CARD_TEMPLATES } from "./cardTemplates";
import { resolveCardPrivacy } from "./cardPrivacy";
import {
  getDesktopIconsVisible, launchTool, listDesktopShortcuts, openFolderOrTerminal, openSettingsWindow, openWindowsSettingsPage,
  readCachedIconsDataUrls, readWorkspaceLayoutConfig, resolveShortcutIconSrc, saveWorkspaceLayoutConfig,
  setDesktopIconsHidden, setDesktopOverlay,
  type DesktopShortcut, type DesktopShortcutsChangedPayload, type LoadedPlugin, type LoadedTheme,
} from "./ipc";
import { readOrganizerLayout, type OrganizerLayout } from "./organizerLayout";
import { PluginBridgeHost } from "./pluginBridge";
import type { CardInstance } from "./types";
import { isAllowedSystemIconPath, resolveWorkspaceLaunch, validWorkspacePath } from "./workspaceEntries";
import { createWorkspaceFileSearch, migrateSearchMode } from "./workspaceFileSearch";

export interface SandboxLayout {
  key: string;
  pluginId: string;
  layoutId: string;
  entry: string;
  permissions: string[];
  /** 本布局声明接管/取代的既有非敏感卡片类型（例如 desktop-organizer） */
  replaces: string[];
  /** 同一插件贡献的所有主题 ID（供受控 theme.select 严格校验，严禁越权切换其他主题） */
  siblingThemeIds: string[];
  variant?: string;
  options?: Record<string, unknown>;
}

/** 下发给沙箱的宿主卡片安全摘要（绝不包含保险箱密文、邮件正文、随笔内容） */
export interface WorkspaceCardSummary {
  id: string;
  kind: CardInstance["kind"];
  pluginTypeId?: string;
  title: string;
  privacy: boolean;
  hidden: boolean;
  itemCount: number;
  /** 卡片推荐宽高（优先取 classic desktopLayout，其次插件 defaultSize / 内置模板 defaultSize） */
  preferredWidth?: number;
  preferredHeight?: number;
  /** 沙箱工作区专用推荐高度/上限（来自插件 manifest.workspaceSize 或内置默认，不影响经典桌面） */
  workspacePreferredHeight?: number;
  workspaceMaxHeight?: number;
}

/** 沙箱上报的方案 A 真实卡片槽位矩形（逻辑 px，严格裁剪至视口） */
export interface WorkspaceCardSlot {
  cardId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  clipTop?: number;
  clipBottom?: number;
  /** 仅在可放大/还原的列表视图或放大视图下传布尔值；未传时宿主不渲染头部「放大/还原」按钮 */
  expanded?: boolean;
  /** 由工作区外层容器（如展开态 .sheet）统一承载玻璃底与边框时设为 true，避免割裂或双层边框 */
  frameless?: boolean;
  /** 可选的内容自适应高度上限，仅适用于未放大的工作区槽位。 */
  fitMaxHeight?: number;
  /** 可选序号徽标（如 "05"），用于与工作区标题前的序号风格对齐 */
  ordinal?: string;
}

/** 沙箱上报的浮层遮挡矩形（如个性化弹窗、新增菜单、编辑器），用于对宿主槽位精确镂空 */
export interface WorkspaceOccluder {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkspaceHostCallbacks {
  onSelectTheme?: (themeId: string) => void;
  onSetSlots?: (slots: WorkspaceCardSlot[], occluders: WorkspaceOccluder[]) => void;
  onOpenGallery?: () => void;
  onUpdateOrganizer?: (layout: OrganizerLayout) => void;
  onRequestDeleteCard?: (cardId: string) => void;
  onRevealCard?: (cardId: string) => void;
  onAddContainerItem?: (cardId: string, path: string, title?: string, folder?: boolean) => void;
  onRemoveContainerItem?: (cardId: string, itemId: string) => void;
  onContextMenu?: (params: Record<string, unknown>) => Promise<unknown>;
  onSetDesktopIconsHidden?: (hidden: boolean) => void;
}

const MAX_SLOTS = 12;
const MAX_OCCLUDERS = 8;

// 主题合并时保留来源对象。不能用同名主题、同名布局或跨包引用获得其他插件的能力。
export function resolveSandboxLayout(
  theme: LoadedTheme, plugins: LoadedPlugin[], enabled: string[],
): SandboxLayout | null {
  const ref = theme.workspace?.layout;
  if (!ref?.layoutId || ref.layoutId.startsWith("builtin.")) return null;
  const owner = plugins.find(p => enabled.includes(p.manifest.id) && p.themes?.includes(theme));
  if (!owner) return null;
  const layout = owner.manifest.contributes.workspaceLayouts?.find(x => x.layoutId === ref.layoutId);
  if (layout?.rendering !== "sandbox" || layout.apiVersion !== 1 || !layout.entry) return null;
  const { id: pluginId, permissions, version } = owner.manifest;
  const replaces = Array.isArray(layout.replaces)
    ? layout.replaces.filter((id): id is string => id === "desktop-organizer")
    : [];
  const siblingThemeIds = (owner.themes ?? []).map(t => t.id);
  return {
    // 不把 theme.id 放进 key：同插件多套场景主题共享同一工作区时切换配色不重挂载 iframe。
    key: JSON.stringify([pluginId, version, layout.layoutId, layout.entry, permissions]),
    pluginId, layoutId: layout.layoutId, entry: layout.entry, permissions, replaces, siblingThemeIds,
    options: ref.config, variant: ref.defaultVariant ?? layout.defaultVariant,
  };
}

// 切入沙箱或在同布局主题间切换时跳过经典排版重置；离开沙箱回到非沙箱主题时允许目标主题正常接管。
export function isWorkspaceTransition(prev: LoadedTheme, next: LoadedTheme) {
  const prevId = prev.workspace?.layout?.layoutId;
  const nextId = next.workspace?.layout?.layoutId;
  const isSandbox = (id?: string) => !!id && !id.startsWith("builtin.");
  if (isSandbox(nextId)) return true;
  if (isSandbox(prevId) && !isSandbox(nextId)) return false;
  return false;
}

/** 内置/官方常见卡片在沙箱工作区中的默认推荐高度兜底（插件自身声明 workspaceSize 时优先生效） */
const BUILTIN_WORKSPACE_SIZE_HINTS: Record<string, { preferredHeight: number; maxHeight: number }> = {
  "clipboard-history": { preferredHeight: 560, maxHeight: 720 },
  "ai-assistant": { preferredHeight: 600, maxHeight: 760 },
  mail: { preferredHeight: 540, maxHeight: 720 },
  notes: { preferredHeight: 500, maxHeight: 680 },
  "todo-list": { preferredHeight: 520, maxHeight: 700 },
  "quick-commands": { preferredHeight: 460, maxHeight: 640 },
  container: { preferredHeight: 480, maxHeight: 680 },
  vault: { preferredHeight: 360, maxHeight: 520 },
};

const clampWorkspaceHintHeight = (v: unknown): number | undefined => {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return Math.max(160, Math.min(1400, Math.round(v)));
};

function resolveWorkspaceSizeHint(
  card: CardInstance,
  plugins: LoadedPlugin[],
): { workspacePreferredHeight?: number; workspaceMaxHeight?: number } {
  let rawPref: number | undefined;
  let rawMax: number | undefined;
  if (card.pluginTypeId) {
    for (const p of plugins) {
      const ct = p.manifest.contributes.cardTypes?.find(t => t.typeId === card.pluginTypeId);
      if (ct?.workspaceSize) {
        rawPref = clampWorkspaceHintHeight(ct.workspaceSize.preferredHeight);
        rawMax = clampWorkspaceHintHeight(ct.workspaceSize.maxHeight);
        break;
      }
    }
  }
  if (rawPref === undefined && rawMax === undefined) {
    const key = card.pluginTypeId || card.kind;
    const fallback = BUILTIN_WORKSPACE_SIZE_HINTS[key];
    if (fallback) {
      rawPref = fallback.preferredHeight;
      rawMax = fallback.maxHeight;
    }
  }
  if (rawPref !== undefined && rawMax !== undefined && rawMax < rawPref) {
    rawMax = rawPref;
  }
  return {
    ...(rawPref !== undefined ? { workspacePreferredHeight: rawPref } : {}),
    ...(rawMax !== undefined ? { workspaceMaxHeight: rawMax } : {}),
  };
}

/** 解析卡片推荐尺寸：优先使用用户在桌面保存的 desktopLayout，回退至插件/内置模板声明的 defaultSize。 */
function resolvePreferredCardSize(
  card: CardInstance,
  plugins: LoadedPlugin[],
): {
  preferredWidth?: number;
  preferredHeight?: number;
  workspacePreferredHeight?: number;
  workspaceMaxHeight?: number;
} {
  const positive = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 120 ? Math.round(v) : undefined;
  let w = positive(card.desktopLayout?.width);
  let h = positive(card.desktopLayout?.height);
  if ((!w || !h) && card.pluginTypeId) {
    for (const p of plugins) {
      const ct = p.manifest.contributes.cardTypes?.find(t => t.typeId === card.pluginTypeId);
      if (ct?.defaultSize) {
        w ??= positive(ct.defaultSize.width);
        h ??= positive(ct.defaultSize.height);
        break;
      }
    }
  }
  if (!w || !h) {
    const tpl = CORE_CARD_TEMPLATES.find(t => t.kind === card.kind);
    if (tpl?.defaultSize) {
      w ??= positive(tpl.defaultSize.width);
      h ??= positive(tpl.defaultSize.height);
    }
  }
  return {
    ...(w ? { preferredWidth: w } : {}),
    ...(h ? { preferredHeight: h } : {}),
    ...resolveWorkspaceSizeHint(card, plugins),
  };
}

/** 始终由胶囊/设置窗承载、不在桌面或沙箱工作区展出的卡片类型 */
const WORKSPACE_HIDDEN_CARD_TYPES = new Set<string>(["reminder-board"]);

/** 构造下发给沙箱的宿主真实卡片摘要（排除已被接管、已隐藏或仅限胶囊/设置窗的卡片） */
export function buildWorkspaceCardSummaries(
  cards: CardInstance[],
  plugins: LoadedPlugin[],
  replaces: readonly string[],
): WorkspaceCardSummary[] {
  const replaced = new Set(replaces);
  const out: WorkspaceCardSummary[] = [];
  for (const card of cards) {
    if (!card) continue;
    if (card.hidden) continue;
    if (card.pluginTypeId && (replaced.has(card.pluginTypeId) || WORKSPACE_HIDDEN_CARD_TYPES.has(card.pluginTypeId))) {
      continue;
    }
    const isPrivacy = Boolean(resolveCardPrivacy(card, plugins));
    out.push({
      id: card.id,
      kind: card.kind,
      ...(card.pluginTypeId ? { pluginTypeId: card.pluginTypeId } : {}),
      title: card.title,
      privacy: isPrivacy,
      hidden: false,
      itemCount: Array.isArray(card.items) ? card.items.length : 0,
      ...resolvePreferredCardSize(card, plugins),
    });
  }
  return out;
}

/** 提取被接管的桌面整理卡当前布局，供沙箱共享同一套 OrganizerLayout 唯一事实源 */
export function buildWorkspaceOrganizerSnapshot(cards: CardInstance[]) {
  const organizer = cards.find(c => c.pluginTypeId === "desktop-organizer");
  if (!organizer) return undefined;
  return {
    cardId: organizer.id,
    layout: readOrganizerLayout(organizer.pluginConfig?.organizerLayout),
  };
}

/** 清洗并裁剪沙箱上报的方案 A 真实卡片槽位 */
export function sanitizeWorkspaceSlots(
  raw: unknown,
  viewportWidth: number,
  viewportHeight: number,
  allowedCardIds: ReadonlySet<string>,
): WorkspaceCardSlot[] {
  if (!Array.isArray(raw)) return [];
  const maxW = Math.max(1, Number.isFinite(viewportWidth) ? viewportWidth : 1);
  const maxH = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : 1);
  const result: WorkspaceCardSlot[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (result.length >= MAX_SLOTS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.cardId !== "string" || !allowedCardIds.has(rec.cardId) || seen.has(rec.cardId)) continue;
    const nums = [rec.x, rec.y, rec.width, rec.height];
    if (!nums.every(v => typeof v === "number" && Number.isFinite(v))) continue;
    const rawX = rec.x as number;
    const rawY = rec.y as number;
    const rawW = rec.width as number;
    const rawH = rec.height as number;
    if (rawW < 40 || rawH < 40) continue;
    // 保留槽位真实逻辑尺寸，避免卡片从视口上下边缘探入/滑出时被永久压扁（可视裁剪交由 clipTop/clipBottom + clipPath 处理）；
    // 同时限制坐标在合理范围并丢弃完全处于视口外的槽位，与快速滚动位移快路径保持一致。
    const width = Math.min(maxW, rawW);
    const height = Math.min(maxH, rawH);
    const x = Math.max(-maxW, Math.min(maxW * 2, rawX));
    const y = Math.max(-maxH * 2, Math.min(maxH * 2, rawY));
    if (x + width <= 0 || x >= maxW || y + height <= 0 || y >= maxH) continue;
    seen.add(rec.cardId);
    const slot: WorkspaceCardSlot = { cardId: rec.cardId, x, y, width, height };
    if (typeof rec.clipTop === "number" && Number.isFinite(rec.clipTop) && rec.clipTop > 0) {
      slot.clipTop = Math.min(height, rec.clipTop);
    }
    if (typeof rec.clipBottom === "number" && Number.isFinite(rec.clipBottom) && rec.clipBottom > 0) {
      slot.clipBottom = Math.min(height, rec.clipBottom);
    }
    if (typeof rec.expanded === "boolean") {
      slot.expanded = rec.expanded;
    }
    if (rec.frameless === true) {
      slot.frameless = true;
    }
    if (!slot.expanded && typeof rec.fitMaxHeight === "number" &&
        Number.isFinite(rec.fitMaxHeight) && rec.fitMaxHeight >= 40 && maxH >= 40) {
      slot.fitMaxHeight = Math.floor(Math.min(maxH, rec.fitMaxHeight));
    }
    if (typeof rec.ordinal === "string" && /^\d{1,3}$/.test(rec.ordinal.trim())) {
      slot.ordinal = rec.ordinal.trim();
    }
    result.push(slot);
  }
  return result;
}

/** 清洗并裁剪沙箱上报的浮层遮挡矩形 */
export function sanitizeWorkspaceOccluders(
  raw: unknown,
  viewportWidth: number,
  viewportHeight: number,
): WorkspaceOccluder[] {
  if (!Array.isArray(raw)) return [];
  const maxW = Math.max(1, Number.isFinite(viewportWidth) ? viewportWidth : 1);
  const maxH = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : 1);
  const result: WorkspaceOccluder[] = [];
  for (const item of raw) {
    if (result.length >= MAX_OCCLUDERS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const nums = [rec.x, rec.y, rec.width, rec.height];
    if (!nums.every(v => typeof v === "number" && Number.isFinite(v))) continue;
    const rawX = rec.x as number;
    const rawY = rec.y as number;
    const rawW = rec.width as number;
    const rawH = rec.height as number;
    if (rawW <= 0 || rawH <= 0) continue;
    const x1 = Math.max(0, Math.min(maxW, rawX));
    const y1 = Math.max(0, Math.min(maxH, rawY));
    const x2 = Math.max(0, Math.min(maxW, rawX + rawW));
    const y2 = Math.max(0, Math.min(maxH, rawY + rawH));
    const width = x2 - x1;
    const height = y2 - y1;
    if (width < 2 || height < 2) continue;
    result.push({ x: x1, y: y1, width, height });
  }
  return result;
}

/**
 * 计算槽位在叠加滚动裁剪（clipTop/clipBottom）与浮层遮挡矩形（occluders）后的精确 CSS clip-path。
 * 使用网格减法输出互不重叠的可见子矩形，避免 evenodd/nonzero 规则在多浮层交叉时发生反转或桥接缝隙。
 */
export function buildSlotClipPath(
  slot: WorkspaceCardSlot,
  occluders: readonly WorkspaceOccluder[],
): string | undefined {
  const clipTop = slot.clipTop ?? 0;
  const clipBottom = slot.clipBottom ?? 0;
  const vl = 0;
  const vt = clipTop;
  const vr = slot.width;
  const vb = slot.height - clipBottom;
  if (vb <= vt || vr <= vl) {
    return "inset(100%)";
  }
  const holes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  for (const occ of occluders) {
    const x1 = Math.max(vl, occ.x - slot.x);
    const y1 = Math.max(vt, occ.y - slot.y);
    const x2 = Math.min(vr, occ.x + occ.width - slot.x);
    const y2 = Math.min(vb, occ.y + occ.height - slot.y);
    if (x2 > x1 && y2 > y1) {
      holes.push({ x1, y1, x2, y2 });
    }
  }
  if (holes.length === 0) {
    return clipTop > 0 || clipBottom > 0
      ? `inset(${clipTop}px 0px ${clipBottom}px 0px)`
      : undefined;
  }
  const xs = [...new Set([vl, vr, ...holes.flatMap(h => [h.x1, h.x2])])].sort((a, b) => a - b);
  const ys = [...new Set([vt, vb, ...holes.flatMap(h => [h.y1, h.y2])])].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let yi = 0; yi < ys.length - 1; yi++) {
    const y1 = ys[yi];
    const y2 = ys[yi + 1];
    if (y2 <= y1) continue;
    const cy = (y1 + y2) / 2;
    let runStart: number | null = null;
    for (let xi = 0; xi < xs.length - 1; xi++) {
      const x1 = xs[xi];
      const x2 = xs[xi + 1];
      if (x2 <= x1) continue;
      const cx = (x1 + x2) / 2;
      const blocked = holes.some(h => cx > h.x1 && cx < h.x2 && cy > h.y1 && cy < h.y2);
      if (!blocked) {
        if (runStart === null) runStart = x1;
      } else if (runStart !== null) {
        parts.push(`M${runStart} ${y1}H${x1}V${y2}H${runStart}Z`);
        runStart = null;
      }
    }
    if (runStart !== null) {
      parts.push(`M${runStart} ${y1}H${xs[xs.length - 1]}V${y2}H${runStart}Z`);
    }
  }
  return parts.length > 0 ? `path("${parts.join(" ")}")` : "inset(100%)";
}

// 同一布局跨重挂载串行保存，切回时等上一笔原子写完成再读。
const writes = new Map<string, Promise<void>>();
const slot = (layout: SandboxLayout) => JSON.stringify([layout.pluginId, layout.layoutId]);
export async function openWorkspaceStore(layout: SandboxLayout) {
  const { pluginId, layoutId } = layout;
  const id = slot(layout);
  await writes.get(id)?.catch(() => undefined);
  let state = await readWorkspaceLayoutConfig(pluginId, layoutId);
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("布局配置格式错误");
  return {
    get: () => state,
    async set(key: unknown, value: unknown) {
      if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(key) || value === undefined) {
        throw new Error("布局配置键值无效");
      }
      const task = (writes.get(id) ?? Promise.resolve()).catch(() => undefined).then(async () => {
        const updated = { ...state, [key]: value };
        await saveWorkspaceLayoutConfig(pluginId, layoutId, updated);
        state = updated;
      });
      writes.set(id, task);
      try { await task; } finally { if (writes.get(id) === task) writes.delete(id); }
      return { ok: true };
    },
  };
}

export type WorkspaceStore = Awaited<ReturnType<typeof openWorkspaceStore>>;

/** 批量解析图标缓存键为 data URL（沙箱 srcDoc opaque-origin 内无法直连 tdicon://，通过宿主安全内联） */
export async function resolveIconDataUrlsCached(
  keys: readonly (string | null | undefined)[],
  cache: Map<string, string>,
): Promise<Map<string, string>> {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const raw of keys) {
    const key = typeof raw === "string" ? raw.trim() : "";
    if (!key || cache.has(key) || seen.has(key)) continue;
    seen.add(key);
    missing.push(key);
  }
  if (missing.length > 0 && typeof readCachedIconsDataUrls === "function") {
    try {
      const fetched = await readCachedIconsDataUrls(missing);
      for (const [k, url] of Object.entries(fetched ?? {})) {
        if (typeof url === "string" && url.startsWith("data:image/png;base64,")) {
          cache.set(k, url);
        }
      }
    } catch {
      // 单测或旧后端环境下静默回退
    }
  }
  return cache;
}

// 主动读取与变更事件共用白名单，透传 scope 以便沙箱区分受信任系统虚拟图标。
function workspaceShortcut(item: DesktopShortcut, iconCache?: ReadonlyMap<string, string>) {
  const key = typeof item.iconCacheKey === "string" ? item.iconCacheKey.trim() : "";
  const iconSrc = (key && iconCache?.get(key)) || resolveShortcutIconSrc(item);
  return { name: item.name, path: item.path, kind: item.kind, scope: item.scope, iconSrc };
}

export function workspaceDesktopChange(
  payload: DesktopShortcutsChangedPayload | { count: number },
  iconCache?: ReadonlyMap<string, string>,
) {
  // 整理器手动刷新只发 count。空对象表示需要重新读取，不能误报成桌面已清空。
  if (!payload || !("shortcuts" in payload) || !Array.isArray(payload.shortcuts)) return {};
  return {
    shortcuts: payload.shortcuts.map(item => workspaceShortcut(item, iconCache)),
    renames: Array.isArray(payload.renames)
      ? payload.renames.map(({ oldPath, newPath }) => ({ oldPath, newPath })) : [],
  };
}

export function createWorkspaceBridge(
  layout: SandboxLayout,
  store: WorkspaceStore,
  cards: () => CardInstance[],
  report: (raw: unknown, rawInteractive?: unknown) => number,
  callbacks: WorkspaceHostCallbacks = {},
  getViewport: () => { width: number; height: number } = () => ({ width: 1280, height: 720 }),
) {
  migrateSearchMode(layout.pluginId, store.get());
  const fileSearch = createWorkspaceFileSearch(layout.pluginId);
  return new PluginBridgeHost(layout.pluginId, layout.permissions, {
    storageGet: async ({ key }) => {
      const data = store.get();
      if (key === undefined) return data;
      return typeof key === "string" && Object.hasOwn(data, key) ? data[key] : null;
    },
    storageSet: ({ key, value }) => store.set(key, value),
    hitRegionSetShapes: async ({ shapes, interactiveShapes }) => ({
      ok: true,
      count:
        interactiveShapes !== undefined
          ? report(shapes, interactiveShapes)
          : report(shapes),
    }),
    uiContextMenu: params =>
      callbacks.onContextMenu ? callbacks.onContextMenu(params) : Promise.resolve({ ok: false }),
    desktopIcons: async params => {
      if (typeof params.hidden === "boolean") {
        await setDesktopIconsHidden(params.hidden);
        callbacks.onSetDesktopIconsHidden?.(params.hidden);
        return { ok: true, hidden: params.hidden, visible: !params.hidden };
      }
      if (typeof params.visible === "boolean") {
        const hidden = !params.visible;
        await setDesktopIconsHidden(hidden);
        callbacks.onSetDesktopIconsHidden?.(hidden);
        return { ok: true, hidden, visible: params.visible };
      }
      const visible = await getDesktopIconsVisible();
      return { ok: true, hidden: !visible, visible };
    },
    themeSelect: async ({ themeId }) => {
      if (typeof themeId !== "string" || !layout.siblingThemeIds.includes(themeId)) {
        throw new Error("仅允许切换到当前插件声明的主题预设");
      }
      callbacks.onSelectTheme?.(themeId);
      return { ok: true, themeId };
    },
    workspaceSetSlots: async ({ slots, occluders }) => {
      const vp = getViewport();
      const allowedIds = new Set(
        cards()
          .filter(c => !(c.pluginTypeId && layout.replaces.includes(c.pluginTypeId)))
          .map(c => c.id),
      );
      const next = sanitizeWorkspaceSlots(slots, vp.width, vp.height, allowedIds);
      const nextOccluders = sanitizeWorkspaceOccluders(occluders, vp.width, vp.height);
      callbacks.onSetSlots?.(next, nextOccluders);
      return { ok: true, count: next.length };
    },
    workspaceAction: async params => {
      const action = params.action;
      if (action === "openGallery") {
        callbacks.onOpenGallery?.();
        return { ok: true };
      }
      if (action === "exitOverlay") {
        await setDesktopOverlay(false);
        return { ok: true };
      }
      if (action === "openSettings") {
        if (params.page === "search") await openSettingsWindow("search");
        else await openSettingsWindow();
        return { ok: true };
      }
      if (action === "openWindowsSettings") {
        if (params.page !== "display" && params.page !== "personalization") {
          throw new Error("不支持的系统设置页面");
        }
        await openWindowsSettingsPage(params.page);
        return { ok: true };
      }
      if (action === "revealCard" && typeof params.cardId === "string") {
        callbacks.onRevealCard?.(params.cardId);
        return { ok: true };
      }
      if (action === "updateOrganizer") {
        if (!layout.replaces.includes("desktop-organizer")) {
          throw new Error("当前工作区未声明接管 desktop-organizer");
        }
        const nextLayout = readOrganizerLayout(params.organizerLayout);
        callbacks.onUpdateOrganizer?.(nextLayout);
        return { ok: true };
      }
      if (action === "deleteCard" && typeof params.cardId === "string") {
        callbacks.onRequestDeleteCard?.(params.cardId);
        return { ok: true };
      }
      if (action === "addContainerItem" && typeof params.cardId === "string") {
        const folder = params.openFolder === true || params.folder === true;
        if (!validWorkspacePath(params.path, folder)) {
          throw new Error("仅允许添加安全的本机应用、文件或目录");
        }
        const target = cards().find(c => c.id === params.cardId && c.kind === "container" && !c.pluginTypeId);
        if (!target) throw new Error("目标通用容器卡不存在");
        const title = typeof params.title === "string" && params.title.trim() ? params.title.trim().slice(0, 80) : undefined;
        callbacks.onAddContainerItem?.(params.cardId, params.path, title, folder);
        return { ok: true };
      }
      if (action === "removeContainerItem" && typeof params.cardId === "string" && typeof params.itemId === "string") {
        const target = cards().find(c => c.id === params.cardId && c.kind === "container" && !c.pluginTypeId);
        if (!target) throw new Error("目标通用容器卡不存在");
        callbacks.onRemoveContainerItem?.(params.cardId, params.itemId);
        return { ok: true };
      }
      throw new Error("不支持的工作区操作");
    },
    fsRead: async params => {
      if (params.target !== "desktop.shortcuts") return fileSearch(params);
      const list = await listDesktopShortcuts();
      const cache = new Map<string, string>();
      await resolveIconDataUrlsCached(list.map(i => i.iconCacheKey), cache);
      return list.map(item => workspaceShortcut(item, cache));
    },
    shellLaunch: async params => {
      // 只接受当前可见入口 ID 或用户维护的本机路径。拒绝命令、参数和工作目录注入。
      if (params.command != null || params.args != null || params.workingDir != null) {
        throw new Error("工作区不支持命令或启动参数");
      }
      let launch;
      if (params.cardId != null || params.itemId != null) {
        if (!layout.permissions.includes("workspace.read") ||
            typeof params.cardId !== "string" || typeof params.itemId !== "string") {
          throw new Error("未授权工作区入口");
        }
        launch = resolveWorkspaceLaunch(cards(), params.cardId, params.itemId);
        if (!launch) throw new Error("入口已移除或不可用");
      } else {
        const isSystem = params.openFolder !== true && isAllowedSystemIconPath(params.path);
        if (!isSystem && !validWorkspacePath(params.path, params.openFolder === true)) {
          throw new Error("仅允许本机应用、文件和目录或受信任系统图标");
        }
        launch = { path: params.path as string, openFolder: params.openFolder === true };
      }
      try {
        if (launch.openFolder) await openFolderOrTerminal(launch.path, false);
        else await launchTool({ path: launch.path, workingDir: launch.workingDir });
      } catch {
        throw new Error("启动失败，请检查入口或文件权限");
      }
      return { ok: true };
    },
  });
}
