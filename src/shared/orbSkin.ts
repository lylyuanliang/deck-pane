// 悬浮球皮肤（插件）契约类型与纯函数工具。
//
// 设计见 docs/superpowers/specs/2026-12-11-orb-plugin-skin-design.md：
// 插件只提供 HTML 模板 + CSS，行为由宿主按 data-orb 绑定挂载。

import type { PageThumb } from "./pageThumbs";

/** 宿主动作白名单：插件只能引用，不能新增 */
export const ORB_ACTION_IDS = [
  "new-card",
  "cycle-theme",
  "align-desktop",
  "toggle-hide-all",
  "open-settings",
] as const;

export type OrbActionId = (typeof ORB_ACTION_IDS)[number];

/** 行为绑定名：宿主按这些名字找节点并挂行为 */
export const ORB_BINDINGS = [
  "drag",
  "panel",
  "actions",
  "pager",
  "dots",
  "stage",
  "page-card",
] as const;

export type OrbBinding = (typeof ORB_BINDINGS)[number];

/** 值节点名：宿主只写数据，不挂行为 */
export const ORB_VALUE_NAMES = [
  "page-badge",
  "current-page",
  "page-count",
  "page-index",
  "page-name",
  "card-count",
  "thumbnail",
  "dots",
  "action-label",
  "icon",
] as const;

export type OrbValueName = (typeof ORB_VALUE_NAMES)[number];

/** 内置兜底皮肤 id：与旧值 "stack" 等价 */
export const BUILTIN_ORB_SKIN_ID = "builtin.orb-stack";

/** 已废弃的内置 id：老数据里可能还存着 */
export const LEGACY_ORB_SKIN_IDS: Record<string, string> = {
  stack: BUILTIN_ORB_SKIN_ID,
  "radial-stack": "deckpane.orb-radial",
};

/** 插件提供的皮肤资源（由 Rust 侧加载并清洗后下发） */
export interface OrbSkinAssets {
  id: string;
  name: string;
  html: string;
  css: string;
  tokens: Record<string, string>;
}

/** 一页的可视数据：页名、卡片数、布局缩略图 */
export interface OrbPageView {
  index: number;
  name: string;
  cardCount: number;
  thumb: PageThumb;
}

export interface OrbSkinData {
  pages: OrbPageView[];
  currentPage: number;
  /** 显式页数（用于判断「自动创建」标记） */
  explicitPages: number;
  allCardsHidden: boolean;
}

/** 把插件 id 转成合法 CSS 类名片段：deckpane.orb-radial → deckpane-orb-radial */
export function skinClassSuffix(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
}

/** 皮肤根类名：插件 CSS 必须以它为作用域前缀 */
export function skinRootClass(id: string): string {
  return `td-orb-skin-${skinClassSuffix(id)}`;
}

/** 数字补零：1 → "01" */
export function formatPadded(value: number): string {
  return String(Math.max(0, Math.trunc(value))).padStart(2, "0");
}

/**
 * 解析值节点的 page 属性：
 * - `current` / `next` / 数字 / 缺省
 * 返回值可能越界，调用方自行回退。
 */
export function resolvePageAttr(
  raw: string | null,
  current: number,
  total: number,
): number {
  if (!raw) return current;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "current" || normalized === "self") return current;
  if (normalized === "next") return Math.min(total - 1, current + 1);
  if (normalized === "prev") return Math.max(0, current - 1);
  const parsed = Number.parseInt(normalized, 10);
  if (!Number.isFinite(parsed)) return current;
  return Math.min(Math.max(0, parsed), Math.max(0, total - 1));
}

/** 是否是合法宿主动作 id */
export function isOrbActionId(value: string): value is OrbActionId {
  return (ORB_ACTION_IDS as readonly string[]).includes(value);
}

/** 是否是已登记的绑定名 */
export function isOrbBinding(value: string): value is OrbBinding {
  return (ORB_BINDINGS as readonly string[]).includes(value);
}

/** 是否是已登记的值名 */
export function isOrbValueName(value: string): value is OrbValueName {
  return (ORB_VALUE_NAMES as readonly string[]).includes(value);
}

/**
 * 把存储的 orbStyle 解析成当前可用的皮肤 id。
 *
 * - 命中已装插件 → 原样返回
 * - 旧值 stack / radial-stack → 映射
 * - 仍未命中 → 回退内置
 */
export function resolveOrbSkinId(
  stored: string | undefined,
  availablePluginIds: readonly string[],
): string {
  const raw = (stored ?? "").trim();
  if (!raw) return BUILTIN_ORB_SKIN_ID;
  const mapped = LEGACY_ORB_SKIN_IDS[raw];
  const candidate = mapped ?? raw;
  if (candidate === BUILTIN_ORB_SKIN_ID) return BUILTIN_ORB_SKIN_ID;
  return availablePluginIds.includes(candidate) ? candidate : BUILTIN_ORB_SKIN_ID;
}
