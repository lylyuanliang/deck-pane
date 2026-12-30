// 桌面「新建」二级菜单模板缓存与菜单树构造器（供右键菜单宿主与沙箱工作区共用）
import {
  DEFAULT_DESKTOP_NEW_TEMPLATES,
  createDesktopItem,
  listDesktopNewTemplates,
} from "./ipc";
import type { CreatedDesktopItem, DesktopNewTemplate } from "./ipc";
import { validateLocalFileName } from "./nativeContextMenu";
import type { CustomContextMenuAction } from "./nativeContextMenu";

let cachedTemplates: DesktopNewTemplate[] | null = null;
let loadingTemplates: Promise<DesktopNewTemplate[]> | null = null;

/** 清理缓存的新建模板清单（供测试或重读 ShellNew 场景使用） */
export function clearDesktopNewTemplatesCache(): void {
  cachedTemplates = null;
  loadingTemplates = null;
}

/** 懒加载并缓存本机可用桌面新建模板（内置项 + Windows 注册表 ShellNew 探测项） */
export async function loadDesktopNewTemplates(): Promise<DesktopNewTemplate[]> {
  if (cachedTemplates && cachedTemplates.length > 0) {
    return cachedTemplates;
  }
  if (!loadingTemplates) {
    loadingTemplates = listDesktopNewTemplates()
      .then((list) => {
        const resolved =
          Array.isArray(list) && list.length > 0
            ? list
            : [...DEFAULT_DESKTOP_NEW_TEMPLATES];
        cachedTemplates = resolved;
        return resolved;
      })
      .catch(() => {
        const fallback = [...DEFAULT_DESKTOP_NEW_TEMPLATES];
        cachedTemplates = fallback;
        return fallback;
      })
      .finally(() => {
        loadingTemplates = null;
      });
  }
  return loadingTemplates;
}

function resolveTemplateIcon(
  tpl: DesktopNewTemplate,
): NonNullable<CustomContextMenuAction["icon"]> {
  if (tpl.isDir) {
    return "folder-plus";
  }
  if (tpl.iconKind === "zip") {
    return "archive";
  }
  if (tpl.iconKind === "doc") {
    return "doc";
  }
  if (tpl.iconKind === "sheet") {
    return "sheet";
  }
  if (tpl.iconKind === "slide") {
    return "slide";
  }
  return "file-text";
}

function resolveTemplateLabel(tpl: DesktopNewTemplate): string {
  if (tpl.isDir) {
    return "新建文件夹";
  }
  return `新建${tpl.label}`;
}

export interface BuildDesktopNewMenuOptions {
  id?: string;
  label?: string;
  group?: string;
  onCreated?: (item: CreatedDesktopItem) => void;
  onError?: (err: unknown) => void;
}

/**
 * 构造主题化右键菜单中的「新建 ▸」二级菜单节点
 *
 * 点击任意模板会直接调用宿主 `create_desktop_item` 在真实桌面原子创建并自动防重名，
 * 点击「新建自定义文件…」则切换为菜单内联输入表单。
 */
export async function buildDesktopNewMenuAction(
  options: BuildDesktopNewMenuOptions = {},
): Promise<CustomContextMenuAction> {
  const templates = await loadDesktopNewTemplates();
  const children: CustomContextMenuAction[] = templates.map((tpl) => ({
    id: `desktop-new-${tpl.id}`,
    label: resolveTemplateLabel(tpl),
    shortcut: tpl.isDir ? undefined : tpl.extension || undefined,
    icon: resolveTemplateIcon(tpl),
    group: tpl.isDir ? undefined : "files",
    primary: tpl.isDir,
    onSelect: async () => {
      try {
        const created = await createDesktopItem({ templateId: tpl.id });
        if (!created) {
          throw new Error("未能创建桌面项目");
        }
        options.onCreated?.(created);
        return `已新建「${created.name}」`;
      } catch (err) {
        options.onError?.(err);
        throw err;
      }
    },
  }));

  children.push({
    id: "desktop-new-custom-file",
    label: "新建自定义文件…",
    icon: "file-plus",
    group: "custom",
    inputPrompt: {
      title: "新建自定义文件",
      placeholder: "例如：config.json、script.py",
      submitLabel: "创建",
      validate: (value) => validateLocalFileName(value),
      onSubmit: async (rawName) => {
        try {
          const created = await createDesktopItem({
            templateId: "custom",
            name: rawName.trim(),
          });
          if (!created) {
            throw new Error("未能创建桌面文件");
          }
          options.onCreated?.(created);
          return `已新建「${created.name}」`;
        } catch (err) {
          options.onError?.(err);
          throw err;
        }
      },
    },
  });

  return {
    id: options.id ?? "desktopNew",
    label: options.label ?? "新建",
    icon: "folder-plus",
    group: options.group,
    children,
  };
}
