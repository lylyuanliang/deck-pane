// 插件市场发现页：自适应卡片网格 + 动态有效标签筛选 + 独立详情弹窗 + 历史版本安装
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download } from "lucide-react";
import { satisfiesVersion } from "../shared/version";
import { describeMarketErrorCode } from "../shared/marketErrors";
import { ModalPortal } from "./ModalPortal";
import { PluginMarketCard } from "./PluginMarketCard";
import {
  PluginMarketDetailModal,
  type DetailEntryState,
} from "./PluginMarketDetailModal";
import {
  buildActiveTagOptions,
  buildTagLabelMap,
  displayMarketVersion,
  formatContributes,
  formatMarketDownloadsBadge,
  formatPublishedDate,
  localizedText,
  marketDownloadsSortScore,
  marketIconCandidates,
  marketScreenshotGroups,
} from "../shared/pluginMarketMeta";
import {
  appVersion,
  cancelPluginInstall,
  checkPluginUpdates,
  describeMarketError,
  installPlugin,
  listenPluginInstallProgress,
  listenPluginsChanged,
  pluginMarketDetail,
  pluginMarketIndex,
  type MarketIndexPayload,
  type MarketPlugin,
  type PluginUpdateInfo,
} from "../shared/ipc";

const CAPABILITY_TABS: Array<{ id: string; label: string }> = [
  { id: "all", label: "全部" },
  { id: "theme", label: "主题" },
  { id: "card", label: "卡片" },
  { id: "orb", label: "悬浮球" },
];

interface InstallState {
  stage: string;
  percent: number;
}

export interface PluginMarketPanelProps {
  /** 已装插件 id 列表，用于显示「已安装 / 重新安装」 */
  installedIds: string[];
  /** 本机已装版本：pluginId → version */
  installedVersions: Record<string, string>;
  /** 安装/卸载完成后通知外部刷新插件列表 */
  onPluginsChanged: () => void | Promise<void>;
}

export function PluginMarketPanel({
  installedIds,
  installedVersions,
  onPluginsChanged,
}: PluginMarketPanelProps) {
  const [payload, setPayload] = useState<MarketIndexPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{
    code?: string;
    message: string;
    detail?: string;
    retryable: boolean;
  } | null>(null);
  const [query, setQuery] = useState("");
  const [capability, setCapability] = useState("all");
  const [activeTags, setActiveTags] = useState<string[]>([]);
  const [sortBy, setSortBy] = useState<"default" | "downloads">("default");
  const [installs, setInstalls] = useState<Record<string, InstallState>>({});
  const [updates, setUpdates] = useState<PluginUpdateInfo[]>([]);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  /** 当前宿主版本，用于判断索引里的 hostRequires 是否满足 */
  const [hostVersion, setHostVersion] = useState<string>("");
  /** 打开详情弹窗时按需拉取的 DETAIL.md（key = 包名@版本） */
  const [details, setDetails] = useState<Record<string, DetailEntryState>>({});
  /** 权限升级待确认：记录目标插件、展示名、精确目标版本与后端给出的新增权限说明 */
  const [pendingPermission, setPendingPermission] = useState<{
    name: string;
    displayName: string;
    version: string;
    detail: string;
  } | null>(null);
  const [justInstalled, setJustInstalled] = useState<Record<string, string>>({});
  const mountedRef = useRef(true);

  useEffect(() => {
    if (!pendingPermission) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPendingPermission(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingPermission]);

  const load = useCallback(async (force: boolean) => {
    setLoading(true);
    setError(null);
    try {
      const next = await pluginMarketIndex(force);
      if (!mountedRef.current) return;
      setPayload(next);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(describeMarketError(err));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    // 打开发现页强制刷新一次：索引缓存 TTL 为 24h，断网时后端会自动回落旧缓存并标记 stale
    void load(true);
    void appVersion()
      .then((value) => {
        if (mountedRef.current) setHostVersion(value);
      })
      .catch(() => undefined);
    void checkPluginUpdates()
      .then((list) => {
        if (mountedRef.current) setUpdates(Array.isArray(list) ? list : []);
      })
      .catch(() => undefined);
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    void listenPluginInstallProgress((event) => {
      if (disposed) return;
      setInstalls((prev) => ({
        ...prev,
        [event.name]: { stage: event.stage, percent: event.percent },
      }));
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });
    void listenPluginsChanged(() => {
      if (disposed) return;
      void onPluginsChanged();
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });
    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [onPluginsChanged]);

  const plugins = payload?.index.plugins ?? [];
  const tagLabelMap = useMemo(
    () => buildTagLabelMap(payload?.index.tags),
    [payload],
  );

  // 动态标签筛选栏：只保留当前索引里真正被使用到的标签（以及已选中项）
  const availableTags = useMemo(
    () => buildActiveTagOptions(plugins, payload?.index.tags, activeTags),
    [plugins, payload, activeTags],
  );

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    const list = plugins.filter((plugin) => {
      if (capability !== "all") {
        const caps = plugin.capabilities ?? [];
        if (!caps.includes(capability)) return false;
      }
      if (activeTags.length > 0) {
        const tags = plugin.tags ?? [];
        if (!activeTags.every((tag) => tags.includes(tag))) return false;
      }
      if (!keyword) return true;
      const localizedTags = (plugin.tags ?? []).map((id) => tagLabelMap[id] ?? id);
      const haystack = [
        plugin.name,
        localizedText(plugin.title, ""),
        localizedText(plugin.description, ""),
        plugin.author ?? "",
        ...(plugin.tags ?? []),
        ...localizedTags,
        ...(plugin.keywords ?? []),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(keyword);
    });
    if (sortBy === "downloads") {
      return [...list].sort((a, b) => {
        const diff = marketDownloadsSortScore(b) - marketDownloadsSortScore(a);
        if (diff !== 0) return diff;
        return a.name.localeCompare(b.name);
      });
    }
    return list;
  }, [plugins, capability, activeTags, query, tagLabelMap, sortBy]);

  const isInstalled = useCallback(
    (pluginId: string) =>
      Boolean(justInstalled[pluginId]) || installedIds.includes(pluginId),
    [justInstalled, installedIds],
  );
  const installedVersionOf = useCallback(
    (pluginId: string) => installedVersions[pluginId] ?? justInstalled[pluginId],
    [installedVersions, justInstalled],
  );

  const handleInstall = useCallback(
    async (
      plugin: MarketPlugin,
      acceptPermissions = false,
      targetVersion?: string,
    ) => {
      const effectiveVersion = targetVersion || displayMarketVersion(plugin);
      setError(null);
      setPendingPermission(null);
      setInstalls((prev) => ({
        ...prev,
        [plugin.name]: { stage: "downloading", percent: 0 },
      }));
      try {
        await installPlugin(plugin.name, targetVersion, acceptPermissions);
        const installedId = plugin.pluginId ?? "";
        if (installedId && mountedRef.current) {
          setJustInstalled((prev) => ({
            ...prev,
            [installedId]: effectiveVersion || prev[installedId] || "",
          }));
        }
        await onPluginsChanged();
        void checkPluginUpdates()
          .then((list) => {
            if (mountedRef.current) setUpdates(Array.isArray(list) ? list : []);
          })
          .catch(() => undefined);
      } catch (err) {
        const described = describeMarketError(err);
        if (described.code === "E_PERMISSIONS") {
          // 权限升级必须先由用户确认，同时精确记住目标版本避免确认后装回默认版
          if (mountedRef.current) {
            setPendingPermission({
              name: plugin.name,
              displayName: localizedText(plugin.title, plugin.name),
              version: targetVersion ?? "",
              detail: described.detail ?? described.message,
            });
          }
        } else if (mountedRef.current) {
          setError(described);
        }
      } finally {
        if (mountedRef.current) {
          setInstalls((prev) => {
            const next = { ...prev };
            delete next[plugin.name];
            return next;
          });
        }
      }
    },
    [onPluginsChanged],
  );

  const handleCancel = useCallback(async (name: string) => {
    await cancelPluginInstall(name).catch(() => undefined);
  }, []);

  const toggleTag = (tag: string) => {
    setActiveTags((prev) =>
      prev.includes(tag) ? prev.filter((item) => item !== tag) : [...prev, tag],
    );
  };

  /** 打开详情弹窗时按需拉取说明并按包名@版本缓存 */
  const loadDetail = useCallback(
    (name: string, version: string | undefined) => {
      const key = `${name}@${version ?? ""}`;
      if (!version || details[key]) return;
      setDetails((prev) => ({ ...prev, [key]: { loading: true } }));
      void pluginMarketDetail(name, version)
        .then((markdown) => {
          if (!mountedRef.current) return;
          setDetails((prev) => ({
            ...prev,
            [key]: { loading: false, markdown },
          }));
        })
        .catch((err: unknown) => {
          if (!mountedRef.current) return;
          const message =
            err && typeof err === "object" && "message" in err
              ? String((err as { message: unknown }).message)
              : "读取插件说明失败";
          setDetails((prev) => ({
            ...prev,
            [key]: { loading: false, error: message },
          }));
        });
    },
    [details],
  );

  const openDetail = (plugin: MarketPlugin) => {
    setSelectedName(plugin.name);
    loadDetail(plugin.name, displayMarketVersion(plugin) || undefined);
  };

  const renderInstallAction = (plugin: MarketPlugin) => {
    const installed = isInstalled(plugin.pluginId ?? "");
    const installing = installs[plugin.name];
    const currentVersion = plugin.pluginId
      ? installedVersionOf(plugin.pluginId)
      : undefined;
    const latestVersion = displayMarketVersion(plugin);
    const newer =
      installed &&
      Boolean(currentVersion) &&
      Boolean(latestVersion) &&
      latestVersion !== currentVersion;
    const compatible =
      !hostVersion ||
      satisfiesVersion(hostVersion, plugin.hostRequires ?? undefined);

    if (installing) {
      return (
        <div className="w-24 text-right">
          <div
            className="mb-1 text-[0.625rem]"
            style={{ color: "var(--td-text-muted)" }}
          >
            {installing.stage} {installing.percent}%
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full"
            style={{ background: "var(--td-item-bg)" }}
          >
            <div
              className="h-full transition-[width] duration-200 ease-out"
              style={{
                width: `${installing.percent}%`,
                background: "var(--td-accent)",
              }}
            />
          </div>
          <button
            type="button"
            onClick={() => void handleCancel(plugin.name)}
            className="mt-1 cursor-pointer text-[0.625rem] underline"
            style={{ color: "var(--td-text-muted)" }}
          >
            取消
          </button>
        </div>
      );
    }

    if (plugin.yanked) {
      return (
        <span
          className="text-[0.6875rem]"
          style={{ color: "var(--td-text-muted)" }}
        >
          不可安装
        </span>
      );
    }

    if (!compatible) {
      return (
        <span
          className="text-[0.6875rem]"
          style={{ color: "var(--td-text-muted)" }}
        >
          版本不兼容
        </span>
      );
    }

    return (
      <button
        type="button"
        data-testid={`plugin-install-${plugin.name}`}
        onClick={() => void handleInstall(plugin)}
        className="cursor-pointer rounded-lg border px-3 py-1 text-[0.6875rem] font-medium"
        style={{
          borderColor: "var(--td-accent)",
          color: newer
            ? "var(--td-on-accent)"
            : installed
              ? "var(--td-text-muted)"
              : "var(--td-accent)",
          background: newer ? "var(--td-accent)" : "transparent",
        }}
      >
        {newer ? "更新" : installed ? "重新安装" : "安装"}
      </button>
    );
  };

  const selectedPlugin = selectedName
    ? plugins.find((item) => item.name === selectedName) ?? null
    : null;
  const selectedVersion = selectedPlugin
    ? displayMarketVersion(selectedPlugin)
    : "";
  const selectedDetailKey = selectedPlugin
    ? `${selectedPlugin.name}@${selectedVersion}`
    : "";
  const selectedCompatible = selectedPlugin
    ? !hostVersion ||
      satisfiesVersion(hostVersion, selectedPlugin.hostRequires ?? undefined)
    : true;
  const selectedVersionEntry = selectedPlugin?.versions?.find(
    (item) => item.version === selectedVersion,
  );
  const errorHint = error
    ? describeMarketErrorCode(error.code, error.retryable)
    : null;

  return (
    <div className="space-y-3">
      {updates.length > 0 && (
        <div
          className="rounded-xl border px-3 py-2 text-[0.75rem]"
          style={{
            borderColor: "var(--td-accent)",
            background: "rgba(var(--td-card-rgb) / 0.5)",
            color: "var(--td-text-primary)",
          }}
        >
          有 {updates.length} 个更新可用（
          {updates
            .map((item) => `${item.name} ${item.current}→${item.latest}`)
            .join("、")}
          ）· 不会自动安装
        </div>
      )}

      {error && (
        <div
          className="rounded-xl border px-3 py-2 text-[0.75rem]"
          style={{
            borderColor: "var(--td-danger)",
            color: "var(--td-danger)",
          }}
        >
          <div className="font-semibold">{errorHint?.title}</div>
          <div>{error.message}</div>
          <div className="mt-0.5 opacity-80">{errorHint?.advice}</div>
          {error.detail && (
            <div className="mt-0.5 break-all opacity-60">{error.detail}</div>
          )}
          {errorHint?.canRetry && (
            <button
              type="button"
              onClick={() => void load(true)}
              className="mt-1 cursor-pointer underline"
            >
              重试
            </button>
          )}
        </div>
      )}

      {pendingPermission && (
        <ModalPortal>
          <div
            role="dialog"
            aria-modal="true"
            aria-label="权限升级确认"
            data-hit-region="modal"
            data-testid="plugin-permission-modal"
            onClick={() => setPendingPermission(null)}
            className="fixed inset-0 z-[9999] flex items-center justify-center td-backdrop p-4"
          >
            <div
              onClick={(event) => event.stopPropagation()}
              className="td-modal-surface td-border-soft w-[min(420px,92vw)] space-y-3 rounded-2xl border p-5 shadow-2xl"
              style={{ color: "var(--td-text-primary)" }}
            >
              <div className="space-y-1">
                <div className="text-sm font-semibold">该版本申请了额外权限</div>
                <div
                  className="text-xs"
                  style={{ color: "var(--td-text-muted)" }}
                >
                  {pendingPermission.displayName}
                  {pendingPermission.version
                    ? ` v${pendingPermission.version}`
                    : ""}
                </div>
              </div>
              <div className="td-surface-item td-border-soft rounded-xl border px-3 py-2.5 text-xs leading-relaxed">
                {pendingPermission.detail}
              </div>
              <div
                className="text-[0.6875rem]"
                style={{ color: "var(--td-text-muted)" }}
              >
                不确认则保留当前已安装版本，不会自动提权。
              </div>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setPendingPermission(null)}
                  className="td-surface-item td-border-soft cursor-pointer rounded-lg border px-3 py-1.5 text-xs"
                  style={{ color: "var(--td-text-muted)" }}
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="plugin-permission-accept"
                  onClick={() => {
                    const target = plugins.find(
                      (item) => item.name === pendingPermission.name,
                    );
                    if (target) {
                      void handleInstall(
                        target,
                        true,
                        pendingPermission.version || undefined,
                      );
                    }
                  }}
                  className="cursor-pointer rounded-lg px-3.5 py-1.5 text-xs font-medium transition-opacity hover:opacity-90"
                  style={{
                    background: "var(--td-accent)",
                    color: "var(--td-on-accent)",
                  }}
                >
                  确认并安装
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* 顶部筛选栏与索引状态 */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-1 flex-wrap items-center gap-1.5 min-w-[260px]">
          {CAPABILITY_TABS.map((tab) => {
            const active = capability === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setCapability(tab.id)}
                className="cursor-pointer rounded-full border px-2.5 py-1 text-[0.6875rem] transition-colors"
                style={{
                  borderColor: active
                    ? "var(--td-accent)"
                    : "var(--td-card-border)",
                  color: active
                    ? "var(--td-accent)"
                    : "var(--td-text-secondary)",
                  background: active
                    ? "rgba(var(--td-card-rgb) / 0.85)"
                    : "transparent",
                  fontWeight: active ? 600 : 400,
                }}
              >
                {tab.label}
              </button>
            );
          })}
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索插件、作者或标签"
            className="ml-1 min-w-[180px] flex-1 rounded-xl border bg-transparent px-2.5 py-1.5 text-[0.75rem]"
            style={{
              borderColor: "var(--td-card-border)",
              color: "var(--td-text-primary)",
            }}
          />
          <button
            type="button"
            data-testid="plugin-sort-downloads"
            onClick={() =>
              setSortBy((prev) => (prev === "downloads" ? "default" : "downloads"))
            }
            title="按 npm 近 30 天下载热度降序排列"
            className="cursor-pointer whitespace-nowrap rounded-full border px-2.5 py-1 text-[0.6875rem] transition-colors"
            style={{
              borderColor:
                sortBy === "downloads"
                  ? "var(--td-accent)"
                  : "var(--td-card-border)",
              color:
                sortBy === "downloads"
                  ? "var(--td-accent)"
                  : "var(--td-text-secondary)",
              background:
                sortBy === "downloads"
                  ? "rgba(var(--td-card-rgb) / 0.85)"
                  : "transparent",
              fontWeight: sortBy === "downloads" ? 600 : 400,
            }}
          >
            按热度
          </button>
        </div>
        <div
          className="ml-auto flex items-center gap-2 text-[0.6875rem]"
          style={{ color: "var(--td-text-secondary)" }}
          data-testid="plugin-index-status"
        >
          <span className="whitespace-nowrap">
            {payload
              ? `索引${payload.source === "cache" ? "（缓存）" : ""}${
                  payload.stale ? " · 离线数据" : ""
                } · ${
                  payload.fetchedAt
                    ? new Date(payload.fetchedAt).toLocaleTimeString()
                    : "-"
                }`
              : "尚未加载索引"}
          </span>
          <button
            type="button"
            data-testid="plugin-index-refresh"
            onClick={() => void load(true)}
            disabled={loading}
            className="cursor-pointer whitespace-nowrap rounded-lg border px-2 py-0.5 disabled:opacity-50"
            style={{
              borderColor: "var(--td-card-border)",
              color: "var(--td-accent)",
            }}
          >
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </div>

      {/* 动态有效标签筛选栏：仅展示至少有 1 个插件使用的标签及计数 */}
      {availableTags.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-1.5"
          data-testid="plugin-tag-bar"
        >
          {availableTags.map((tag) => {
            const active = activeTags.includes(tag.id);
            return (
              <button
                key={tag.id}
                type="button"
                data-testid={`plugin-tag-filter-${tag.id}`}
                onClick={() => toggleTag(tag.id)}
                className="cursor-pointer rounded-full border px-2 py-0.5 text-[0.625rem] transition-colors"
                style={{
                  borderColor: active
                    ? "var(--td-accent)"
                    : "var(--td-card-border)",
                  color: active
                    ? "var(--td-accent)"
                    : "var(--td-text-secondary)",
                  background: active
                    ? "rgba(var(--td-card-rgb) / 0.85)"
                    : "transparent",
                }}
              >
                {tag.label}
                <span className="ml-1 opacity-70">{tag.count}</span>
              </button>
            );
          })}
          {activeTags.length > 0 && (
            <button
              type="button"
              onClick={() => setActiveTags([])}
              className="cursor-pointer px-1.5 py-0.5 text-[0.625rem] underline"
              style={{ color: "var(--td-text-muted)" }}
            >
              清空标签
            </button>
          )}
        </div>
      )}

      {/* 主体：自适应卡片网格 */}
      {loading && plugins.length === 0 ? (
        <div
          className="rounded-2xl border border-dashed py-10 text-center text-[0.75rem]"
          style={{
            borderColor: "var(--td-card-border)",
            color: "var(--td-text-muted)",
          }}
        >
          正在拉取插件索引…
        </div>
      ) : filtered.length === 0 ? (
        <div
          className="rounded-2xl border border-dashed py-10 text-center text-[0.75rem]"
          style={{
            borderColor: "var(--td-card-border)",
            color: "var(--td-text-muted)",
          }}
        >
          {plugins.length === 0
            ? "索引里还没有收录插件"
            : "没有符合条件的插件，试试清空筛选"}
        </div>
      ) : (
        <div
          data-testid="plugin-market-grid"
          className="columns-[260px] gap-x-3.5"
        >
          {filtered.map((plugin) => {
            const version = displayMarketVersion(plugin);
            const shots = marketScreenshotGroups(plugin);
            const iconUrls = marketIconCandidates(plugin);
            const compatible =
              !hostVersion ||
              satisfiesVersion(hostVersion, plugin.hostRequires ?? undefined);
            const cardTags = (plugin.tags ?? []).map((id) => ({
              id,
              label: tagLabelMap[id] ?? id,
            }));

            return (
              <PluginMarketCard
                key={plugin.name}
                testId={`plugin-card-${plugin.name}`}
                titleTestId={`plugin-title-${plugin.name}`}
                title={localizedText(plugin.title, plugin.name)}
                subtitle={plugin.name}
                version={version}
                description={localizedText(plugin.description, "")}
                iconName={plugin.name}
                iconUrls={iconUrls}
                screenshots={shots}
                capabilities={plugin.capabilities ?? []}
                hasBusContract={plugin.hasBusContract}
                tags={cardTags}
                badges={
                  <>
                    {!compatible && (
                      <span
                        className="rounded px-1.5 py-0.5 text-[0.625rem]"
                        style={{ color: "var(--td-warning)" }}
                      >
                        需要 {plugin.hostRequires}
                      </span>
                    )}
                    {plugin.yanked && (
                      <span
                        className="rounded px-1.5 py-0.5 text-[0.625rem]"
                        style={{ color: "var(--td-danger)" }}
                      >
                        已下架
                      </span>
                    )}
                  </>
                }
                footerMeta={(() => {
                  const dlBadge = formatMarketDownloadsBadge(plugin.downloads);
                  const authorLabel = plugin.author
                    ? `作者 · ${plugin.author}`
                    : plugin.name;
                  if (!dlBadge) return authorLabel;
                  return (
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <span className="truncate">{authorLabel}</span>
                      <span
                        data-testid={`plugin-downloads-${plugin.name}`}
                        title="npm 官方下载统计参考（按天更新）"
                        className="inline-flex shrink-0 items-center gap-0.5 tabular-nums opacity-85"
                      >
                        <Download className="h-3 w-3 shrink-0" />
                        {dlBadge}
                      </span>
                    </span>
                  );
                })()}
                actions={renderInstallAction(plugin)}
                onOpenDetail={() => openDetail(plugin)}
                onSelectTag={(tagId) => {
                  if (!activeTags.includes(tagId)) {
                    setActiveTags((prev) => [...prev, tagId]);
                  }
                }}
              />
            );
          })}
        </div>
      )}

      {/* 独立详情弹窗 */}
      {selectedPlugin && (
        <PluginMarketDetailModal
          title={localizedText(selectedPlugin.title, selectedPlugin.name)}
          subtitle={
            selectedPlugin.pluginId
              ? `${selectedPlugin.name} · ${selectedPlugin.pluginId}`
              : selectedPlugin.name
          }
          version={selectedVersion}
          description={localizedText(selectedPlugin.description, "")}
          iconName={selectedPlugin.name}
          iconUrls={marketIconCandidates(selectedPlugin)}
          screenshots={marketScreenshotGroups(selectedPlugin)}
          capabilities={selectedPlugin.capabilities ?? []}
          hasBusContract={selectedPlugin.hasBusContract}
          tags={(selectedPlugin.tags ?? []).map((id) => ({
            id,
            label: tagLabelMap[id] ?? id,
          }))}
          author={selectedPlugin.author}
          maintainer={selectedPlugin.maintainer}
          license={selectedPlugin.license}
          repository={selectedPlugin.repository}
          contributesSummary={formatContributes(selectedPlugin.contributes)}
          updatedAt={formatPublishedDate(selectedVersionEntry?.publishedAt)}
          hostRequires={selectedPlugin.hostRequires}
          downloads={selectedPlugin.downloads}
          permissions={selectedVersionEntry?.permissions ?? []}
          headerActions={renderInstallAction(selectedPlugin)}
          versions={selectedPlugin.versions ?? []}
          defaultVersion={selectedVersion}
          installedVersion={
            selectedPlugin.pluginId
              ? installedVersionOf(selectedPlugin.pluginId)
              : undefined
          }
          canInstallVersions={selectedCompatible && !selectedPlugin.yanked}
          installingVersion={Boolean(installs[selectedPlugin.name])}
          onInstallVersion={(targetVersion) => {
            void handleInstall(selectedPlugin, false, targetVersion);
          }}
          detail={details[selectedDetailKey]}
          onClose={() => setSelectedName(null)}
        />
      )}
    </div>
  );
}
