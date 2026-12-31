import { resolveCardPrivacy } from "./cardPrivacy";
import type { CardInstance, CardItem } from "./types";

type WorkspaceItem = {
  id: string;
  title: string;
  kind: "app" | "folder" | "file";
};
type WorkspaceEntry = { id: string; title: string; items: WorkspaceItem[] };
type WorkspaceLaunch = { path: string; openFolder: boolean; workingDir?: string };

// 配置可从 JSON 导入。先对完整集合计数，不能先过滤隐藏项再把重复 ID 误判为唯一。
function uniqueIds(records: { id: string }[]): Set<string> {
  const seen = new Set<string>();
  const unique = new Set<string>();
  for (const record of records) {
    const id = record?.id;
    if (typeof id !== "string" || !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(id)) continue;
    if (seen.has(id)) unique.delete(id);
    else unique.add(id);
    seen.add(id);
  }
  return unique;
}

// 只接受展示名称，避免把用绝对路径或网址代替标题的旧条目透出沙箱。
function safeTitle(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 &&
    !/[\x00-\x1f\x7f]|[a-z]:[\\/]|\\\\|\/\/|%[^%]+%[\\/]/i.test(value);
}

function markedPrivate(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const flags = value as Record<string, unknown>;
  return Boolean(flags.hidden || flags.private || flags.privacy || flags.sensitive);
}

const executable = /\.(exe|lnk)$/i;
const unsafeFile = /\.(bat|cmd|com|ps1|psm1|psd1|vbs?|vbe|js|jse|ws[cfh]|hta|sh|bash|pyw?|rb|pl|scr|pif|msi|msp|cpl|reg|inf|url|scf|application|appref-ms|jar)$/i;
const reservedDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

/** 与后端 WINDOWS_DESKTOP_SYSTEM_ICONS 严格一致的受信任桌面系统图标 CLSID 白名单 */
export const WINDOWS_DESKTOP_SYSTEM_ICON_CLSIDS = new Set([
  "{20D04FE0-3AEA-1069-A2D8-08002B30309D}", // 此电脑
  "{59031A47-3F72-44A7-89C5-5595FE6B30EE}", // 用户的文件
  "{645FF040-5081-101B-9F08-00AA002F954E}", // 回收站
  "{5399E694-6CE5-4D6C-8FCE-1D8870FDCBA0}", // 控制面板
  "{F02C1A0D-BE21-4350-88B0-7367FC96EF3C}", // 网络
]);

/** 校验是否为受信任白名单内的 Windows Shell 系统虚拟图标路径（`shell:::{CLSID}` / `::{CLSID}`） */
export function isAllowedSystemIconPath(path: unknown): path is string {
  if (typeof path !== "string") return false;
  const trimmed = path.trim();
  const lower = trimmed.toLowerCase();
  let clsid = "";
  if (lower.startsWith("shell:::")) {
    clsid = trimmed.slice("shell:::".length);
  } else if (trimmed.startsWith("::")) {
    clsid = trimmed.slice(2);
  } else {
    return false;
  }
  return WINDOWS_DESKTOP_SYSTEM_ICON_CLSIDS.has(clsid.toUpperCase());
}

// 在宿主检查 Windows 盘符绝对路径，拒绝相对跳转、设备名、备用数据流和脚本。
export function validWorkspacePath(path: unknown, folder: boolean): path is string {
  if (typeof path !== "string" || !/^[a-z]:[\\/]/i.test(path)) return false;
  if (/[\x00-\x1f\x7f:"<>|?*]/.test(path.slice(2))) return false;
  const parts = path.slice(3).split(/[\\/]/);
  if (folder && parts.at(-1) === "") parts.pop();
  if (!folder && !parts.at(-1)) return false;
  if (parts.some(part => !part || /[. ]$/.test(part) || reservedDevice.test(part))) return false;
  return folder || !unsafeFile.test(path);
}

function resolveItem(item: CardItem): WorkspaceLaunch | null {
  if (markedPrivate(item) || item.vaultId || item.noteFile || item.url) return null;
  if (item.type === "file" || item.type === "folder") {
    const openFolder = item.type === "folder";
    if (item.toolConfig || !validWorkspacePath(item.targetPath, openFolder)) return null;
    return { path: item.targetPath, openFolder };
  }
  if (item.type !== "tool") return null;
  const tool = item.toolConfig;
  if (!tool || tool.subtype !== "exe" || tool.args || tool.runAsAdmin || tool.silent ||
      !validWorkspacePath(tool.path, false) || !executable.test(tool.path)) return null;
  const launch: WorkspaceLaunch = { path: tool.path, openFolder: false };
  if (tool.workingDir) {
    if (!validWorkspacePath(tool.workingDir, true)) return null;
    const normalized = (s: string) => s.replaceAll("/", "\\").replace(/\\$/, "").toLowerCase();
    const parent = tool.path.slice(0, Math.max(tool.path.lastIndexOf("\\"), tool.path.lastIndexOf("/")) + 1);
    if (normalized(tool.workingDir) !== normalized(parent)) return null;
    launch.workingDir = tool.workingDir;
  }
  return launch;
}

// 仅读取宿主容器。pluginTypeId 在隐私判定中优先于 kind，不能用空插件表推断它是公开的。
function* visibleEntries(cards: CardInstance[]) {
  const cardIds = uniqueIds(cards);
  for (const card of cards) {
    if (!card || !cardIds.has(card.id) || card.kind !== "container" || card.pluginTypeId != null ||
        card.hidden !== false || markedPrivate(card) || markedPrivate(card.pluginConfig) ||
        resolveCardPrivacy(card, []) || !safeTitle(card.title) || !Array.isArray(card.items)) continue;
    const itemIds = uniqueIds(card.items);
    const items = [];
    for (const item of card.items) {
      if (!item || !itemIds.has(item.id) || !safeTitle(item.title)) continue;
      const launch = resolveItem(item);
      if (!launch) continue;
      const kind: WorkspaceItem["kind"] = launch.openFolder ? "folder" : executable.test(launch.path) ? "app" : "file";
      items.push({ item: { id: item.id, title: item.title, kind }, launch });
    }
    if (items.length) yield { id: card.id, title: card.title, items };
  }
}

/** 发往沙箱的白名单字段，不能展开原始卡片、条目或启动配置。 */
export function buildWorkspaceEntries(cards: CardInstance[]): WorkspaceEntry[] {
  return Array.from(visibleEntries(cards), ({ id, title, items }) => ({
    id, title, items: items.map(({ item }) => item),
  }));
}

/** 按 (cardId, itemId) 收集可见入口的图标缓存键，供宿主内部批量转成 data URL 后再下发 */
export function collectWorkspaceEntryIconKeys(cards: CardInstance[]): Map<string, string> {
  const keys = new Map<string, string>();
  const cardById = new Map(cards.map(c => [c.id, c]));
  for (const entry of visibleEntries(cards)) {
    const rawItems = cardById.get(entry.id)?.items ?? [];
    const itemById = new Map(rawItems.map(i => [i.id, i]));
    for (const { item } of entry.items) {
      const iconKey = itemById.get(item.id)?.iconCacheKey?.trim();
      if (iconKey) {
        keys.set(`${entry.id}\0${item.id}`, iconKey);
      }
    }
  }
  return keys;
}

/** 每次运行都从当前卡片重新解析，不接受插件传入的路径或缓存的启动配置。 */
export function resolveWorkspaceLaunch(
  cards: CardInstance[], cardId: string, itemId: string,
): WorkspaceLaunch | null {
  for (const card of visibleEntries(cards)) {
    if (card.id === cardId) return card.items.find(({ item }) => item.id === itemId)?.launch ?? null;
  }
  return null;
}
