// 设置中心分组导航与旧版 ?tab= 路由兼容映射
// 将原有 14 个平铺一级页签整合为 4 组 8 项，职责清晰且兼容所有既有跳转入口

export type SettingsTabId =
  | "general"
  | "appearance"
  | "plugins"
  | "ai"
  | "reminders"
  | "privacy"
  | "data"
  | "system";

export type AppearanceSectionId = "themes" | "layout";
export type DataSectionId = "sync" | "backup" | "storage";

export interface SettingsNavItem {
  id: SettingsTabId;
  label: string;
}

export interface SettingsNavGroup {
  id: string;
  label: string;
  items: SettingsNavItem[];
}

export const SETTINGS_NAV_GROUPS: ReadonlyArray<SettingsNavGroup> = [
  {
    id: "common",
    label: "常用",
    items: [
      { id: "general", label: "常规" },
      { id: "appearance", label: "外观" },
    ],
  },
  {
    id: "features",
    label: "功能",
    items: [
      { id: "plugins", label: "插件" },
      { id: "ai", label: "AI 助手" },
      { id: "reminders", label: "提醒" },
    ],
  },
  {
    id: "security-data",
    label: "隐私和数据",
    items: [
      { id: "privacy", label: "隐私" },
      { id: "data", label: "数据" },
    ],
  },
  {
    id: "system",
    label: "系统",
    items: [{ id: "system", label: "关于" }],
  },
];

export interface ResolvedSettingsRoute {
  tab: SettingsTabId;
  appearanceSection?: AppearanceSectionId;
  dataSection?: DataSectionId;
  advancedOpen?: boolean;
}

/** 将新旧页签 ID 统一解析为新 8 项结构下的目标路由与内部分段 */
export function resolveSettingsRoute(
  value: string | null | undefined,
): ResolvedSettingsRoute | null {
  switch (value) {
    case "general":
    case "edge":
    case "hotkeys":
      return { tab: "general" };
    case "appearance":
    case "themes":
      return { tab: "appearance", appearanceSection: "themes" };
    case "layout":
      return { tab: "appearance", appearanceSection: "layout" };
    case "plugins":
      return { tab: "plugins" };
    case "ai":
      return { tab: "ai" };
    case "reminders":
      return { tab: "reminders" };
    case "privacy":
      return { tab: "privacy" };
    case "sync":
      return { tab: "data", dataSection: "sync" };
    case "data":
    case "backup":
      return { tab: "data", dataSection: "backup" };
    case "storage":
      return { tab: "data", dataSection: "storage" };
    case "system":
    case "about":
      return { tab: "system", advancedOpen: false };
    case "bus":
      return { tab: "system", advancedOpen: true };
    default:
      return null;
  }
}

/** 将停靠边枚举转为中文标签 */
export function formatDockEdgeLabel(edge: "top" | "bottom" | "left" | "right"): string {
  switch (edge) {
    case "top":
      return "顶部";
    case "bottom":
      return "底部";
    case "left":
      return "左侧";
    case "right":
      return "右侧";
  }
}
