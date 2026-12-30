// 插件市场与已安装列表共用的元数据与资源候选工具
import type {
  BuiltinPluginAssets,
  LoadedPlugin,
  MarketContributes,
  MarketDownloads,
  MarketPlugin,
  MarketTag,
} from "./ipc";
import {
  buildAssetCandidates,
  builtinCloudAssetUrls,
  pluginAssetUrls,
} from "./pluginAssets";

export interface ImageCandidateGroup {
  key: string;
  urls: string[];
}

export interface TagOption {
  id: string;
  label: string;
  count: number;
}

/** 未知能力值一律降级为「不支持」，避免索引出现新类型时整页报错 */
export function capabilityLabel(capability: string): string {
  if (capability === "theme") return "主题";
  if (capability === "card") return "卡片";
  if (capability === "orb") return "悬浮球";
  return "不支持";
}

/** 本地化文本读取：中文优先，回退英文与默认值 */
export function localizedText(
  text: { zh?: string | null; en?: string | null } | undefined,
  fallback: string,
): string {
  return text?.zh || text?.en || fallback;
}

/** 展示用版本号：优先 defaultVersion，否则取 versions 中最后一个 */
export function displayMarketVersion(plugin: MarketPlugin): string {
  if (plugin.defaultVersion) return plugin.defaultVersion;
  const versions = Array.isArray(plugin.versions) ? plugin.versions : [];
  return versions.length > 0 ? versions[versions.length - 1].version : "";
}

/** 把 contributes 对象格式化为人类可读摘要列表 */
export function formatContributes(
  contributes?: MarketContributes | null,
): string[] {
  if (!contributes) return [];
  const items: string[] = [];
  if (contributes.cardTypes > 0) items.push(`${contributes.cardTypes} 卡片`);
  if (contributes.themes > 0) items.push(`${contributes.themes} 主题`);
  if ((contributes.workspaceLayouts ?? 0) > 0) {
    items.push(`${contributes.workspaceLayouts} 工作区`);
  }
  if (contributes.orb > 0) items.push(`${contributes.orb} 悬浮球`);
  return items;
}

/** 安全格式化发布时间（仅取日期部分，解析失败返回空串） */
export function formatPublishedDate(raw?: string | null): string {
  if (!raw) return "";
  const time = Date.parse(raw);
  if (Number.isNaN(time)) return "";
  return new Date(time).toISOString().slice(0, 10);
}

/** 将下载量数字压缩为适合卡片展示的短文案（如 1.2k / 1.5万） */
export function formatDownloadCount(count?: number | null): string {
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
    return "";
  }
  const value = Math.floor(count);
  if (value >= 10_000) {
    const wan = value / 10_000;
    return `${wan >= 100 ? Math.round(wan) : wan.toFixed(1).replace(/\.0$/, "")}万`;
  }
  if (value >= 1_000) {
    const k = value / 1_000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(value);
}

/** 提取卡片底部展示的下载量短文案（优先近 30 天） */
export function formatMarketDownloadsBadge(
  downloads?: MarketDownloads | null,
): string {
  if (!downloads) return "";
  if (typeof downloads.month === "number" && Number.isFinite(downloads.month)) {
    return `${formatDownloadCount(downloads.month)}/月`;
  }
  if (typeof downloads.total === "number" && Number.isFinite(downloads.total)) {
    return formatDownloadCount(downloads.total);
  }
  if (typeof downloads.week === "number" && Number.isFinite(downloads.week)) {
    return `${formatDownloadCount(downloads.week)}/周`;
  }
  return "";
}

/** 用于热度排序的下载量权重（缺失返回 -1，自动排在有数据插件之后） */
export function marketDownloadsSortScore(plugin: MarketPlugin): number {
  const downloads = plugin.downloads;
  if (!downloads) return -1;
  if (typeof downloads.month === "number" && Number.isFinite(downloads.month)) {
    return downloads.month;
  }
  if (typeof downloads.total === "number" && Number.isFinite(downloads.total)) {
    return downloads.total;
  }
  if (typeof downloads.week === "number" && Number.isFinite(downloads.week)) {
    return downloads.week;
  }
  return -1;
}

/** 构造标签 ID → 中文显示名映射表（词表外标签原样兜底） */
export function buildTagLabelMap(tags?: MarketTag[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const tag of tags ?? []) {
    map[tag.id] = localizedText(tag.title, tag.id);
  }
  return map;
}

/**
 * 仅提取当前插件集合里实际在用的标签（及当前已选中的标签），按计数降序排列
 *
 * 词表仅用于把 ID 翻译为中文名，不再把 0 插件使用的空标签平铺到筛选栏。
 */
export function buildActiveTagOptions(
  plugins: MarketPlugin[],
  vocabulary: MarketTag[] | undefined,
  activeTags: string[],
): TagOption[] {
  const labelMap = buildTagLabelMap(vocabulary);
  const counts = new Map<string, number>();

  for (const plugin of plugins) {
    for (const tag of plugin.tags ?? []) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  for (const tag of activeTags) {
    if (!counts.has(tag)) {
      counts.set(tag, 0);
    }
  }

  return Array.from(counts.entries())
    .map(([id, count]) => ({
      id,
      label: labelMap[id] ?? id,
      count,
    }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.label.localeCompare(b.label, "zh-Hans-CN");
    });
}

/** 从市场条目构建图标候选 URL 列表 */
export function marketIconCandidates(plugin: MarketPlugin): string[] {
  const version = displayMarketVersion(plugin);
  const asset = plugin.icon ?? "icon.png";
  if (!asset || !version) return [];
  return pluginAssetUrls(plugin.name, version, asset);
}

/** 从市场条目构建截图候选组（最多 8 张） */
export function marketScreenshotGroups(
  plugin: MarketPlugin,
): ImageCandidateGroup[] {
  const version = displayMarketVersion(plugin);
  const shots = Array.isArray(plugin.screenshots) ? plugin.screenshots : [];
  return shots
    .slice(0, 8)
    .map((shot) => {
      const urls = pluginAssetUrls(plugin.name, version, shot);
      return { key: `${plugin.name}@${version}/${shot}`, urls };
    })
    .filter((group) => group.urls.length > 0);
}

/** 从已安装插件推导能力列表 */
export function inferLoadedCapabilities(plugin: LoadedPlugin): string[] {
  const caps: string[] = [];
  if (
    plugin.themes.length > 0 ||
    (plugin.manifest.contributes.themes?.length ?? 0) > 0 ||
    (plugin.manifest.contributes.workspaceLayouts?.length ?? 0) > 0
  ) {
    caps.push("theme");
  }
  if ((plugin.manifest.contributes.cardTypes?.length ?? 0) > 0) {
    caps.push("card");
  }
  if (plugin.orb || plugin.manifest.contributes.orb) {
    caps.push("orb");
  }
  return caps;
}

/** 从已安装插件构造贡献摘要 */
export function inferLoadedContributes(plugin: LoadedPlugin): MarketContributes {
  const workspaceLayouts = plugin.manifest.contributes.workspaceLayouts?.length ?? 0;
  return {
    themes: Math.max(
      plugin.themes.length,
      plugin.manifest.contributes.themes?.length ?? 0,
    ),
    cardTypes: plugin.manifest.contributes.cardTypes?.length ?? 0,
    orb: plugin.orb || plugin.manifest.contributes.orb ? 1 : 0,
    ...(workspaceLayouts > 0 ? { workspaceLayouts } : {}),
  };
}

/** 已安装插件图标候选 URL：本地 tdplugin:// 优先，其次内置云端资产，其次市场索引 CDN */
export function installedIconCandidates(
  plugin: LoadedPlugin,
  marketPlugin?: MarketPlugin,
  builtinAssets?: BuiltinPluginAssets,
): string[] {
  const ordered: string[] = [];
  const pushUnique = (list: string[]) => {
    for (const item of list) {
      if (item && !ordered.includes(item)) ordered.push(item);
    }
  };
  if (plugin.icon) {
    pushUnique(
      buildAssetCandidates({
        pluginId: plugin.manifest.id,
        localPath: plugin.icon,
      }),
    );
  }
  if (builtinAssets?.icon) {
    pushUnique(builtinCloudAssetUrls(builtinAssets.icon));
  }
  pushUnique(
    buildAssetCandidates({
      packageName: marketPlugin?.name ?? null,
      version: marketPlugin ? displayMarketVersion(marketPlugin) : null,
      remotePath: marketPlugin?.icon ?? "icon.png",
    }),
  );
  return ordered;
}

/**
 * 已安装插件截图候选组：
 * - 若本地检测到 screenshots/*，优先走本地 tdplugin://，并在同路径存在远端条目时追加 CDN 回退；
 * - 若为内置插件且索引声明了 builtinAssets，优先走云端 GitHub Pages → jsDelivr；
 * - 若本地缺失（旧版本安装），回退匹配市场索引中的 screenshots。
 */
export function installedScreenshotGroups(
  plugin: LoadedPlugin,
  marketPlugin?: MarketPlugin,
  builtinAssets?: BuiltinPluginAssets,
): ImageCandidateGroup[] {
  const localShots = Array.isArray(plugin.screenshots) ? plugin.screenshots : [];
  const remoteShots = Array.isArray(marketPlugin?.screenshots)
    ? marketPlugin.screenshots
    : [];
  const builtinShots = Array.isArray(builtinAssets?.screenshots)
    ? builtinAssets.screenshots
    : [];
  const remoteVersion = marketPlugin ? displayMarketVersion(marketPlugin) : null;

  if (localShots.length > 0) {
    return localShots
      .slice(0, 8)
      .map((localPath, index) => {
        const remoteMatch = remoteShots.includes(localPath)
          ? localPath
          : remoteShots[index] ?? null;
        const urls = buildAssetCandidates({
          pluginId: plugin.manifest.id,
          localPath,
          packageName: marketPlugin?.name ?? null,
          version: remoteVersion,
          remotePath: remoteMatch,
        });
        return { key: `local:${plugin.manifest.id}/${localPath}`, urls };
      })
      .filter((group) => group.urls.length > 0);
  }

  if (builtinShots.length > 0) {
    return builtinShots
      .slice(0, 8)
      .map((shot) => {
        const urls = builtinCloudAssetUrls(shot);
        return { key: `builtin-cloud:${plugin.manifest.id}/${shot}`, urls };
      })
      .filter((group) => group.urls.length > 0);
  }

  if (marketPlugin && remoteShots.length > 0) {
    return marketScreenshotGroups(marketPlugin);
  }

  return [];
}
