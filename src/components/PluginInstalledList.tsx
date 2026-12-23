// 已安装插件列表（设置窗「插件管理 → 已安装」）
//
// 抽出来的原因同灰卡：它属于市场新增界面，必须吃主题令牌，
// 而写在 2000 行的 SettingsApp 里 `themeTokens.test.ts` 扫不到。
import { useState } from "react";
import { CORE_CARD_TEMPLATES } from "../shared/cardTemplates";
import type { LoadedPlugin } from "../shared/ipc";
import { pluginHasBusContract } from "../shared/cardBus";
import { BusBadge } from "./BusBadge";

/**
 * 插件是否落在用户数据目录（市场安装的位置，可以删除）。
 *
 * 判据来自宿主扫描时打的 `source` 标记，不靠路径猜测：
 * `builtin` = 随应用安装目录分发（含老版本残留），删了还会被覆盖回来。
 */
function isUserInstalled(plugin: LoadedPlugin): boolean {
  return plugin.source !== "builtin" && plugin.source !== "dev";
}

export interface PluginInstalledListProps {
  plugins: LoadedPlugin[];
  enabledPlugins: string[];
  onToggle: (pluginId: string) => void;
  onUninstall: (pluginId: string, name: string) => void;
}

/** 渲染单条插件行（扩展插件与随应用自带的内置插件共用） */
function PluginRow({
  plugin,
  enabled,
  onToggle,
  onUninstall,
}: {
  plugin: LoadedPlugin;
  enabled: boolean;
  onToggle: (pluginId: string) => void;
  onUninstall: (pluginId: string, name: string) => void;
}) {
  // 只有落在用户数据目录的插件才能真正删除；随应用分发与本地调试目录只能禁用
  const uninstallable = isUserInstalled(plugin);
  return (
    <div
      data-testid={`plugin-row-${plugin.manifest.id}`}
      className="flex items-center justify-between gap-4 p-3.5 rounded-2xl border"
      style={{
        borderColor: "var(--td-card-border)",
        background: "var(--td-item-bg)",
      }}
    >
      <div className="space-y-1.5 min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span
            className="font-semibold"
            style={{ color: "var(--td-text-primary)" }}
          >
            {plugin.manifest.name}
          </span>
          {pluginHasBusContract(plugin) && <BusBadge size="md" />}
          <span
            className="text-[0.6875rem] font-mono"
            style={{ color: "var(--td-text-secondary)" }}
          >
            v{plugin.manifest.version}
          </span>
          <span
            className="text-[0.625rem] font-mono"
            style={{ color: "var(--td-text-muted)" }}
          >
            {plugin.manifest.id}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <span
            className="text-[0.625rem] mr-1"
            style={{ color: "var(--td-text-secondary)" }}
          >
            权限:
          </span>
          {plugin.manifest.permissions.length === 0 ? (
            <span
              className="px-1.5 py-0.5 rounded text-[0.625rem]"
              style={{
                background: "var(--td-item-bg)",
                color: "var(--td-text-secondary)",
              }}
            >
              无权限
            </span>
          ) : (
            plugin.manifest.permissions.map((permission) => (
              <span
                key={permission}
                className="px-1.5 py-0.5 rounded text-[0.625rem] font-mono"
                style={{
                  background: "var(--td-item-bg)",
                  color: "var(--td-warning)",
                }}
              >
                {permission}
              </span>
            ))
          )}
        </div>
      </div>

      <div className="flex items-center gap-4 shrink-0">
        <label className="flex items-center gap-2 cursor-pointer shrink-0">
          <span
            className="text-[0.6875rem]"
            style={{ color: "var(--td-text-secondary)" }}
          >
            {enabled ? "已启用" : "已禁用"}
          </span>
          <input
            type="checkbox"
            data-testid={`plugin-toggle-${plugin.manifest.id}`}
            checked={enabled}
            onChange={() => onToggle(plugin.manifest.id)}
            className="td-switch"
          />
        </label>
        {uninstallable ? (
          <button
            type="button"
            data-testid={`plugin-uninstall-${plugin.manifest.id}`}
            onClick={() => onUninstall(plugin.manifest.id, plugin.manifest.name)}
            className="shrink-0 px-2.5 py-1 rounded-lg border text-[0.6875rem]"
            style={{
              borderColor: "var(--td-card-border)",
              color: "var(--td-text-secondary)",
            }}
          >
            卸载
          </button>
        ) : (
          // 随应用分发或本地调试目录挂载的插件不能走 UI 卸载，避免覆盖回弹或误删源码
          <span
            data-testid={
              plugin.source === "dev"
                ? `plugin-dev-${plugin.manifest.id}`
                : `plugin-bundled-${plugin.manifest.id}`
            }
            title={
              plugin.source === "dev"
                ? `本地调试目录只读加载（${plugin.pluginDir}），仅支持禁用或热重载`
                : "随应用安装目录分发，只能禁用；彻底移除需关掉应用后删除该目录"
            }
            className="shrink-0 px-2.5 py-1 rounded-lg border text-[0.6875rem] whitespace-nowrap"
            style={{
              borderColor:
                plugin.source === "dev"
                  ? "var(--td-accent)"
                  : "var(--td-card-border)",
              color:
                plugin.source === "dev"
                  ? "var(--td-accent)"
                  : "var(--td-text-muted)",
            }}
          >
            {plugin.source === "dev" ? "本地调试" : "随应用分发"}
          </span>
        )}
      </div>
    </div>
  );
}

export function PluginInstalledList({
  plugins,
  enabledPlugins,
  onToggle,
  onUninstall,
}: PluginInstalledListProps) {
  // 「应用自带」（随应用分发的插件 + 宿主核心卡片）默认折叠，突出上方用户/市场扩展插件
  const [builtinExpanded, setBuiltinExpanded] = useState(false);

  const externalPlugins = plugins.filter((plugin) => plugin.source !== "builtin");
  const builtinPlugins = plugins.filter((plugin) => plugin.source === "builtin");
  const coreCards = CORE_CARD_TEMPLATES.filter((tpl) => !tpl.deprecated);
  const builtinTotal = builtinPlugins.length + coreCards.length;

  return (
    <div className="space-y-4">
      <section className="space-y-2.5" data-testid="plugin-group-external">
        <div className="flex items-center gap-2 px-1">
          <h3
            className="text-xs font-semibold"
            style={{ color: "var(--td-text-primary)" }}
          >
            扩展插件
          </h3>
          <span
            className="px-1.5 py-0.5 rounded-full text-[0.625rem] font-mono"
            style={{
              background: "var(--td-item-bg)",
              color: "var(--td-text-secondary)",
            }}
          >
            {externalPlugins.length}
          </span>
          <span
            className="text-[0.6875rem]"
            style={{ color: "var(--td-text-muted)" }}
          >
            来自插件市场或本地目录
          </span>
        </div>

        {externalPlugins.length === 0 ? (
          <div
            className="py-8 text-center text-[0.75rem] rounded-2xl border border-dashed"
            style={{
              borderColor: "var(--td-card-border)",
              color: "var(--td-text-muted)",
            }}
          >
            还没有安装扩展插件：点上方「发现」从市场安装，或把插件目录放到{" "}
            <code className="text-[var(--td-text-secondary)]">
              &lt;安装目录&gt;\plugins
            </code>
            {" "}后点「热重载插件」
          </div>
        ) : (
          <div className="space-y-2.5">
            {externalPlugins.map((plugin) => (
              <PluginRow
                key={plugin.manifest.id}
                plugin={plugin}
                enabled={enabledPlugins.includes(plugin.manifest.id)}
                onToggle={onToggle}
                onUninstall={onUninstall}
              />
            ))}
          </div>
        )}
      </section>

      <section className="space-y-2.5" data-testid="plugin-group-builtin">
        <button
          type="button"
          data-testid="plugin-group-builtin-toggle"
          aria-expanded={builtinExpanded}
          onClick={() => setBuiltinExpanded((prev) => !prev)}
          className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl border text-left transition"
          style={{
            borderColor: "var(--td-card-border)",
            background: "var(--td-item-bg)",
          }}
        >
          <span className="flex items-center gap-2 min-w-0">
            <span
              aria-hidden
              className={`inline-block text-[0.625rem] transition-transform ${
                builtinExpanded ? "rotate-90" : ""
              }`}
              style={{ color: "var(--td-text-secondary)" }}
            >
              ▸
            </span>
            <span
              className="text-xs font-semibold shrink-0"
              style={{ color: "var(--td-text-primary)" }}
            >
              应用自带
            </span>
            <span
              className="px-1.5 py-0.5 rounded-full text-[0.625rem] font-mono shrink-0"
              style={{
                borderColor: "var(--td-card-border)",
                color: "var(--td-text-secondary)",
              }}
            >
              {builtinTotal}
            </span>
            <span
              className="text-[0.6875rem] truncate"
              style={{ color: "var(--td-text-muted)" }}
            >
              基础卡片与预置扩展
            </span>
          </span>
          <span
            className="text-[0.6875rem] shrink-0"
            style={{ color: "var(--td-text-muted)" }}
          >
            {builtinExpanded ? "收起" : "展开"}
          </span>
        </button>

        {builtinExpanded && (
          <div className="space-y-2.5">
            {builtinPlugins.map((plugin) => (
              <PluginRow
                key={plugin.manifest.id}
                plugin={plugin}
                enabled={enabledPlugins.includes(plugin.manifest.id)}
                onToggle={onToggle}
                onUninstall={onUninstall}
              />
            ))}

            {coreCards.map((tpl) => (
              <div
                key={tpl.kind}
                data-testid={`core-card-row-${tpl.kind}`}
                className="flex items-center justify-between gap-4 p-3.5 rounded-2xl border"
                style={{
                  borderColor: "var(--td-card-border)",
                  background: "var(--td-item-bg)",
                }}
              >
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span aria-hidden className="text-sm leading-none">
                      {tpl.icon}
                    </span>
                    <span
                      className="font-semibold"
                      style={{ color: "var(--td-text-primary)" }}
                    >
                      {tpl.title}
                    </span>
                    <span
                      className="text-[0.625rem] font-mono"
                      style={{ color: "var(--td-text-muted)" }}
                    >
                      {tpl.kind}
                    </span>
                  </div>
                  <p
                    className="text-[0.6875rem] leading-relaxed"
                    style={{ color: "var(--td-text-secondary)" }}
                  >
                    {tpl.desc}
                  </p>
                </div>

                <div className="flex items-center gap-4 shrink-0">
                  <span
                    className="text-[0.6875rem] whitespace-nowrap"
                    style={{ color: "var(--td-text-muted)" }}
                  >
                    始终启用
                  </span>
                  <span
                    className="shrink-0 px-2.5 py-1 rounded-lg border text-[0.6875rem] whitespace-nowrap"
                    style={{
                      borderColor: "var(--td-card-border)",
                      color: "var(--td-text-muted)",
                    }}
                  >
                    基础卡片
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
