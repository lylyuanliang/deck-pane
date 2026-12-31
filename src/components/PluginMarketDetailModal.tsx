// 插件详情弹窗：大图画廊 + 灯箱预览 + 元数据 + 历史版本选择 + DETAIL.md 说明
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { X } from "lucide-react";
import { BusBadge } from "./BusBadge";
import { ModalPortal } from "./ModalPortal";
import { PluginCardCover } from "./PluginCardCover";
import { PluginIcon } from "./PluginIcon";
import { PluginImagePreviewModal } from "./PluginImagePreviewModal";
import type { MarketDownloads, MarketVersion } from "../shared/ipc";
import { parseInlineMarkdown, parseMarkdownLite } from "../shared/markdownLite";

/** 将单行文本安全渲染为 React 节点（仅支持加粗与行内代码，拒绝 raw HTML） */
function renderInlineText(text: string) {
  return parseInlineMarkdown(text).map((seg, idx) => {
    if (seg.type === "bold") {
      return (
        <strong
          key={idx}
          className="font-semibold"
          style={{ color: "var(--td-text-primary)" }}
        >
          {seg.text}
        </strong>
      );
    }
    if (seg.type === "code") {
      return (
        <code
          key={idx}
          className="rounded px-1 py-0.5 font-mono text-[0.6875rem]"
          style={{
            background: "rgba(var(--td-card-rgb) / 0.78)",
            border: "1px solid var(--td-card-border)",
            color: "var(--td-text-primary)",
          }}
        >
          {seg.text}
        </code>
      );
    }
    return <span key={idx}>{seg.text}</span>;
  });
}
import { isSafeHttpUrl } from "../shared/pluginAssets";
import {
  capabilityLabel,
  formatDownloadCount,
  formatPublishedDate,
  type ImageCandidateGroup,
} from "../shared/pluginMarketMeta";
import type { PluginCardTag } from "./PluginMarketCard";

export interface DetailEntryState {
  loading: boolean;
  markdown?: string;
  error?: string;
}

export interface PluginMarketDetailModalProps {
  title: string;
  subtitle?: string;
  version?: string;
  description?: string;
  iconName: string;
  iconUrls: string[];
  screenshots: ImageCandidateGroup[];
  capabilities: string[];
  hasBusContract?: boolean;
  tags?: PluginCardTag[];
  author?: string | null;
  maintainer?: string | null;
  license?: string | null;
  repository?: string | null;
  contributesSummary?: string[];
  updatedAt?: string;
  hostRequires?: string | null;
  downloads?: MarketDownloads | null;
  permissions: string[];
  /** 头部右侧主操作区（安装/更新 或 启用开关/卸载） */
  headerActions: ReactNode;
  /** 可选：发现页传版本清单以支持安装指定历史版本 */
  versions?: MarketVersion[];
  defaultVersion?: string;
  installedVersion?: string;
  canInstallVersions?: boolean;
  installingVersion?: boolean;
  onInstallVersion?: (version: string) => void;
  /** DETAIL.md 加载状态 */
  detail?: DetailEntryState;
  onClose: () => void;
}

/** 单个缩略图按钮（带候选地址降级） */
function ScreenshotThumb({
  group,
  index,
  title,
  active,
  onSelect,
}: {
  group: ImageCandidateGroup;
  index: number;
  title: string;
  active: boolean;
  onSelect: () => void;
}) {
  const [urlIndex, setUrlIndex] = useState(0);
  const src = group.urls[urlIndex];

  if (!src) return null;

  return (
    <button
      type="button"
      data-testid={`plugin-detail-thumb-${index}`}
      onClick={onSelect}
      className="h-14 w-22 shrink-0 cursor-pointer overflow-hidden rounded-lg border p-0.5 transition-colors"
      style={{
        borderColor: active ? "var(--td-accent)" : "var(--td-card-border)",
        background: "var(--td-item-bg)",
      }}
    >
      <img
        src={src}
        alt={`${title} 缩略图 ${index + 1}`}
        className="h-full w-full rounded object-contain"
        onError={() => setUrlIndex((prev) => prev + 1)}
      />
    </button>
  );
}

export function PluginMarketDetailModal({
  title,
  subtitle,
  version,
  description,
  iconName,
  iconUrls,
  screenshots,
  capabilities,
  hasBusContract = false,
  tags = [],
  author,
  maintainer,
  license,
  repository,
  contributesSummary = [],
  updatedAt,
  hostRequires,
  downloads,
  permissions,
  headerActions,
  versions,
  defaultVersion,
  installedVersion,
  canInstallVersions = false,
  installingVersion = false,
  onInstallVersion,
  detail,
  onClose,
}: PluginMarketDetailModalProps) {
  const [activeShotIndex, setActiveShotIndex] = useState(0);
  const [resolvedShotSrc, setResolvedShotSrc] = useState<string | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);

  useEffect(() => {
    setActiveShotIndex(0);
    setResolvedShotSrc(null);
    setLightboxSrc(null);
  }, [title, subtitle]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // 灯箱打开时先由灯箱处理 Esc，避免一层 Esc 把两层弹窗全关掉
      if (lightboxSrc) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxSrc, onClose]);

  const activeShot = screenshots[activeShotIndex] ?? screenshots[0];
  const safeRepoUrl = isSafeHttpUrl(repository);
  const sortedVersions = versions ? [...versions].reverse() : [];
  const blocks = detail?.markdown ? parseMarkdownLite(detail.markdown) : [];

  return (
    <ModalPortal>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${title} 详情`}
        data-hit-region="modal"
        data-testid="plugin-detail-modal"
        onClick={onClose}
        className="fixed inset-0 z-[9998] flex items-center justify-center td-backdrop p-4"
      >
        <div
          onClick={(event) => event.stopPropagation()}
          className="td-modal-surface td-border-soft flex max-h-[86vh] w-[min(780px,94vw)] flex-col overflow-hidden rounded-2xl border shadow-2xl"
          style={{ color: "var(--td-text-primary)" }}
        >
          {/* 头部 */}
          <div
            className="flex items-start justify-between gap-4 border-b px-5 py-4"
            style={{ borderColor: "var(--td-card-border)" }}
          >
            <div className="flex min-w-0 items-start gap-3">
              <PluginIcon
                name={iconName}
                urls={iconUrls}
                fallbackText={title}
                size={46}
              />
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-semibold">{title}</h3>
                  {hasBusContract && <BusBadge size="md" />}
                  {version && (
                    <span
                      className="font-mono text-[0.6875rem]"
                      style={{ color: "var(--td-text-secondary)" }}
                    >
                      v{version}
                    </span>
                  )}
                  {capabilities.map((cap) => (
                    <span
                      key={cap}
                      className="rounded px-1.5 py-0.5 text-[0.625rem]"
                      style={{
                        background: "var(--td-item-bg)",
                        color: "var(--td-text-secondary)",
                      }}
                    >
                      {capabilityLabel(cap)}
                    </span>
                  ))}
                </div>
                {subtitle && (
                  <div
                    className="truncate font-mono text-[0.6875rem]"
                    style={{ color: "var(--td-text-muted)" }}
                  >
                    {subtitle}
                  </div>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {headerActions}
              <button
                type="button"
                aria-label="关闭详情"
                data-testid="plugin-detail-close"
                onClick={onClose}
                className="cursor-pointer rounded-lg border p-1.5 transition-colors"
                style={{
                  borderColor: "var(--td-card-border)",
                  color: "var(--td-text-secondary)",
                }}
              >
                <X size={15} />
              </button>
            </div>
          </div>

          {/* 滚动主体 */}
          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
            {/* 大图预览与多图切换（无图时直接省略） */}
            {activeShot && activeShot.urls.length > 0 && (
              <div className="space-y-2">
                <button
                  type="button"
                  data-testid="plugin-detail-open-lightbox"
                  onClick={() =>
                    setLightboxSrc(resolvedShotSrc ?? activeShot.urls[0])
                  }
                  className="block w-full cursor-zoom-in text-left focus:outline-none"
                  title="点击查看大图"
                >
                  <PluginCardCover
                    groups={[activeShot]}
                    title={title}
                    mode="contain"
                    className="max-h-[340px]"
                    onResolvedSrc={setResolvedShotSrc}
                  />
                </button>

                {screenshots.length > 1 && (
                  <div className="flex gap-2 overflow-x-auto pb-1">
                    {screenshots.map((group, index) => (
                      <ScreenshotThumb
                        key={group.key}
                        group={group}
                        index={index}
                        title={title}
                        active={index === activeShotIndex}
                        onSelect={() => setActiveShotIndex(index)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {description && (
              <p
                className="text-[0.8125rem] leading-relaxed"
                style={{ color: "var(--td-text-secondary)" }}
              >
                {description}
              </p>
            )}

            {tags.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {tags.map((tag) => (
                  <span
                    key={tag.id}
                    className="rounded-full border px-2 py-0.5 text-[0.6875rem]"
                    style={{
                      borderColor: "var(--td-card-border)",
                      color: "var(--td-text-secondary)",
                    }}
                  >
                    {tag.label}
                  </span>
                ))}
              </div>
            )}

            {/* 元数据信息网格 */}
            <div
              className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-xl border p-3 text-[0.71875rem] sm:grid-cols-3"
              style={{
                borderColor: "var(--td-card-border)",
                background: "var(--td-item-bg)",
              }}
            >
              <div>
                <div style={{ color: "var(--td-text-muted)" }}>作者</div>
                <div style={{ color: "var(--td-text-primary)" }}>
                  {author || "-"}
                </div>
              </div>
              <div>
                <div style={{ color: "var(--td-text-muted)" }}>维护者</div>
                <div style={{ color: "var(--td-text-primary)" }}>
                  {maintainer || author || "-"}
                </div>
              </div>
              <div>
                <div style={{ color: "var(--td-text-muted)" }}>许可证</div>
                <div style={{ color: "var(--td-text-primary)" }}>
                  {license || "-"}
                </div>
              </div>
              <div>
                <div style={{ color: "var(--td-text-muted)" }}>内容构成</div>
                <div style={{ color: "var(--td-text-primary)" }}>
                  {contributesSummary.length > 0
                    ? contributesSummary.join(" · ")
                    : "-"}
                </div>
              </div>
              {downloads &&
                (typeof downloads.month === "number" ||
                  typeof downloads.week === "number" ||
                  typeof downloads.total === "number") && (
                  <div data-testid="plugin-detail-downloads">
                    <div style={{ color: "var(--td-text-muted)" }}>
                      下载热度（参考）
                    </div>
                    <div
                      style={{ color: "var(--td-text-primary)" }}
                      title="来自 npm 官方公开下载统计，按天更新，仅供热度参考"
                    >
                      {[
                        typeof downloads.month === "number"
                          ? `近30天 ${formatDownloadCount(downloads.month)}`
                          : "",
                        typeof downloads.week === "number"
                          ? `近7天 ${formatDownloadCount(downloads.week)}`
                          : "",
                        typeof downloads.month !== "number" &&
                        typeof downloads.total === "number"
                          ? `累计 ${formatDownloadCount(downloads.total)}`
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  </div>
                )}
              <div>
                <div style={{ color: "var(--td-text-muted)" }}>宿主要求</div>
                <div
                  className="font-mono"
                  style={{ color: "var(--td-text-primary)" }}
                >
                  {hostRequires || "不限"}
                </div>
              </div>
              <div>
                <div style={{ color: "var(--td-text-muted)" }}>最近更新</div>
                <div style={{ color: "var(--td-text-primary)" }}>
                  {updatedAt || "-"}
                </div>
              </div>
              <div className="col-span-2 sm:col-span-3">
                <div style={{ color: "var(--td-text-muted)" }}>声明权限</div>
                <div className="mt-1 flex flex-wrap gap-1">
                  {permissions.length === 0 ? (
                    <span style={{ color: "var(--td-text-secondary)" }}>
                      无特殊权限
                    </span>
                  ) : (
                    permissions.map((perm) => (
                      <span
                        key={perm}
                        className="rounded border px-1.5 py-0.5 font-mono text-[0.625rem]"
                        style={{
                          borderColor: "var(--td-card-border)",
                          color: "var(--td-warning)",
                        }}
                      >
                        {perm}
                      </span>
                    ))
                  )}
                </div>
              </div>
              {safeRepoUrl && (
                <div className="col-span-2 sm:col-span-3">
                  <div style={{ color: "var(--td-text-muted)" }}>源码仓库</div>
                  <a
                    href={safeRepoUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="break-all underline"
                    style={{ color: "var(--td-accent)" }}
                  >
                    {safeRepoUrl}
                  </a>
                </div>
              )}
            </div>

            {/* 可安装历史版本列表 */}
            {sortedVersions.length > 0 && (
              <section className="space-y-2" data-testid="plugin-detail-versions">
                <h4
                  className="text-xs font-semibold"
                  style={{ color: "var(--td-text-primary)" }}
                >
                  可用版本 ({sortedVersions.length})
                </h4>
                <div className="space-y-1.5">
                  {sortedVersions.map((item) => {
                    const isCurrent =
                      Boolean(installedVersion) &&
                      installedVersion === item.version;
                    const isDefault = defaultVersion === item.version;
                    const date = formatPublishedDate(item.publishedAt);
                    return (
                      <div
                        key={item.version}
                        data-testid={`plugin-version-row-${item.version}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[0.71875rem]"
                        style={{
                          borderColor: "var(--td-card-border)",
                          background: "var(--td-item-bg)",
                        }}
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className="font-mono font-semibold"
                              style={{ color: "var(--td-text-primary)" }}
                            >
                              v{item.version}
                            </span>
                            {isDefault && (
                              <span
                                className="rounded px-1.5 py-0.5 text-[0.625rem]"
                                style={{
                                  background: "rgba(var(--td-accent-rgb) / 0.16)",
                                  color: "var(--td-accent)",
                                }}
                              >
                                默认
                              </span>
                            )}
                            {isCurrent && (
                              <span
                                className="rounded px-1.5 py-0.5 text-[0.625rem]"
                                style={{
                                  border: "1px solid var(--td-card-border)",
                                  color: "var(--td-text-secondary)",
                                }}
                              >
                                当前版本
                              </span>
                            )}
                            {item.deprecated && (
                              <span
                                className="rounded px-1.5 py-0.5 text-[0.625rem]"
                                style={{ color: "var(--td-warning)" }}
                              >
                                已弃用
                              </span>
                            )}
                            {date && (
                              <span
                                className="text-[0.625rem]"
                                style={{ color: "var(--td-text-muted)" }}
                              >
                                {date}
                              </span>
                            )}
                          </div>
                          <div
                            className="text-[0.625rem]"
                            style={{ color: "var(--td-text-muted)" }}
                          >
                            权限：
                            {(item.permissions ?? []).length === 0
                              ? "无"
                              : (item.permissions ?? []).join("、")}
                          </div>
                        </div>

                        {onInstallVersion && (
                          <button
                            type="button"
                            data-testid={`plugin-install-version-${item.version}`}
                            disabled={
                              !canInstallVersions ||
                              installingVersion ||
                              isCurrent
                            }
                            onClick={() => onInstallVersion(item.version)}
                            className="shrink-0 cursor-pointer rounded-lg border px-2.5 py-1 text-[0.6875rem] font-medium disabled:cursor-not-allowed disabled:opacity-50"
                            style={{
                              borderColor: "var(--td-accent)",
                              color: isCurrent
                                ? "var(--td-text-muted)"
                                : "var(--td-accent)",
                            }}
                          >
                            {isCurrent ? "已安装" : "安装此版本"}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* 详情说明正文 */}
            <section className="space-y-2">
              <h4
                className="text-xs font-semibold"
                style={{ color: "var(--td-text-primary)" }}
              >
                插件说明
              </h4>
              {!detail || detail.loading ? (
                <div
                  data-testid="plugin-detail-loading"
                  className="rounded-xl border border-dashed px-3 py-4 text-[0.71875rem]"
                  style={{
                    borderColor: "var(--td-card-border)",
                    color: "var(--td-text-muted)",
                  }}
                >
                  正在读取作者说明…
                </div>
              ) : detail.error ? (
                <div
                  data-testid="plugin-detail-error"
                  className="rounded-xl border border-dashed px-3 py-4 text-[0.71875rem]"
                  style={{
                    borderColor: "var(--td-card-border)",
                    color: "var(--td-text-muted)",
                  }}
                >
                  作者没有提供说明（{detail.error}）
                </div>
              ) : blocks.length === 0 ? (
                <div
                  className="rounded-xl border border-dashed px-3 py-4 text-[0.71875rem]"
                  style={{
                    borderColor: "var(--td-card-border)",
                    color: "var(--td-text-muted)",
                  }}
                >
                  暂无详细说明内容。
                </div>
              ) : (
                <div
                  data-testid="plugin-detail-body"
                  className="space-y-2 rounded-xl border p-4 text-[0.75rem] leading-relaxed"
                  style={{
                    borderColor: "var(--td-card-border)",
                    background: "var(--td-item-bg)",
                    color: "var(--td-text-secondary)",
                  }}
                >
                  {blocks.map((block, index) => {
                    if (block.type === "heading") {
                      return (
                        <div
                          key={index}
                          className="font-semibold"
                          style={{
                            color: "var(--td-text-primary)",
                            fontSize: 12 + Math.max(0, 4 - block.level),
                          }}
                        >
                          {renderInlineText(block.text)}
                        </div>
                      );
                    }
                    if (block.type === "bullets") {
                      return (
                        <ul key={index} className="list-disc space-y-0.5 pl-4">
                          {block.items.map((item, itemIndex) => (
                            <li key={itemIndex}>{renderInlineText(item)}</li>
                          ))}
                        </ul>
                      );
                    }
                    if (block.type === "ordered") {
                      return (
                        <ol key={index} className="list-decimal space-y-0.5 pl-5">
                          {block.items.map((item, itemIndex) => (
                            <li key={itemIndex}>{renderInlineText(item)}</li>
                          ))}
                        </ol>
                      );
                    }
                    if (block.type === "table") {
                      return (
                        <div
                          key={index}
                          className="overflow-x-auto rounded-lg border"
                          style={{ borderColor: "var(--td-card-border)" }}
                        >
                          <table className="w-full border-collapse text-left text-[0.6875rem]">
                            <thead>
                              <tr
                                style={{
                                  background: "rgba(var(--td-card-rgb) / 0.65)",
                                }}
                              >
                                {block.headers.map((h, hi) => (
                                  <th
                                    key={hi}
                                    className="border-b px-2.5 py-1.5 font-semibold"
                                    style={{
                                      borderColor: "var(--td-card-border)",
                                      color: "var(--td-text-primary)",
                                    }}
                                  >
                                    {renderInlineText(h)}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {block.rows.map((row, ri) => (
                                <tr key={ri}>
                                  {block.headers.map((_, ci) => (
                                    <td
                                      key={ci}
                                      className="border-t px-2.5 py-1.5 align-top"
                                      style={{
                                        borderColor: "var(--td-card-border)",
                                      }}
                                    >
                                      {renderInlineText(row[ci] ?? "")}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      );
                    }
                    if (block.type === "quote") {
                      return (
                        <blockquote
                          key={index}
                          className="border-l-2 pl-3 italic"
                          style={{
                            borderColor: "var(--td-accent)",
                            color: "var(--td-text-muted)",
                          }}
                        >
                          {renderInlineText(block.text)}
                        </blockquote>
                      );
                    }
                    if (block.type === "hr") {
                      return (
                        <hr
                          key={index}
                          className="my-2 border-0 border-t"
                          style={{ borderColor: "var(--td-card-border)" }}
                        />
                      );
                    }
                    if (block.type === "code") {
                      return (
                        <pre
                          key={index}
                          className="overflow-x-auto rounded-lg border p-2.5 text-[0.6875rem] whitespace-pre-wrap break-all"
                          style={{
                            borderColor: "var(--td-card-border)",
                            background: "rgba(var(--td-card-rgb) / 0.7)",
                          }}
                        >
                          {block.text}
                        </pre>
                      );
                    }
                    return <p key={index}>{renderInlineText(block.text)}</p>;
                  })}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>

      {lightboxSrc && (
        <PluginImagePreviewModal
          preview={{
            imageSrc: lightboxSrc,
            title: `${title} 截图预览`,
            actions: [],
          }}
          onAction={() => undefined}
          onClose={() => setLightboxSrc(null)}
        />
      )}
    </ModalPortal>
  );
}
