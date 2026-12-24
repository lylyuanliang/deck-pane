// 设置中心「云同步」页签：WebDAV 连接配置、运行状态、动态卡片清单与缺失插件暂存卡片管理
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Cloud, Loader2, RefreshCw, ShieldAlert, Trash2, Wifi } from "lucide-react";
import {
  defaultSyncConfig,
  defaultSyncStatus,
  listenSyncUpdated,
  syncClearCredentials,
  syncDeleteRemoteCard,
  syncGetChecklist,
  syncGetConfig,
  syncGetStatus,
  syncRunNow,
  syncSaveConfig,
  syncTestConnection,
} from "../shared/syncIpc";
import type { SyncChecklistItem, SyncConfig, SyncStatus, StagedCard } from "../shared/syncIpc";

const SECTION_CLS = "rounded-2xl td-surface p-5 border td-border-soft space-y-4";
const ROW_CLS = "rounded-xl td-surface-item border td-border-soft px-3.5 py-2.5";
const BTN_CLS = "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs td-surface-hover border td-border-soft text-[var(--td-text-primary)] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed";
const BTN_PRIMARY_CLS = "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium bg-[var(--td-accent)] text-white cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed";
const BTN_DANGER_CLS = "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs td-error-surface border td-border-soft cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed";
const INPUT_CLS = "w-full rounded-lg px-2.5 py-1.5 text-xs td-input-surface border td-border-soft text-[var(--td-text-primary)] outline-none";
const LABEL_CLS = "text-[0.6875rem] text-[var(--td-text-muted)]";
const TAG_CLS = "text-[0.625rem] rounded px-1.5 py-px td-surface-hover text-[var(--td-text-muted)]";

const STATE_LABELS: Record<string, string> = { idle: "空闲", syncing: "同步中", ok: "同步成功", error: "同步失败", disabled: "未启用" };
const ORIGIN_LABELS: Record<string, string> = { core: "核心", builtin: "内置", plugin: "插件", remote: "云端" };
const POLL_OPTIONS = [0, 15, 30, 60];

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
/** 对错误文案做二次脱敏，避免任何情况下把密码回显到界面 */
function redactSecret(message: string, secret: string): string {
  return secret ? message.split(secret).join("***") : message;
}
function formatDateTime(value?: string | null): string {
  if (!value) return "暂无记录";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}
/** 判断主机是否为本机或常见内网地址（简单判断，用于明文 HTTP 警告） */
function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host === "::1" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host.startsWith("127.")) return true;
  const parts = host.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || !parts.every((part) => Number.isFinite(part))) return false;
  return (
    parts[0] === 10 ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 169 && parts[1] === 254)
  );
}
/** 非 https 且非本机/内网的 http 地址需要提示明文传输风险 */
function needsPlaintextWarning(endpointUrl: string): boolean {
  const trimmed = endpointUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" && !isLocalOrPrivateHost(parsed.hostname);
  } catch {
    return /^http:\/\//i.test(trimmed);
  }
}
/** 规范化后端配置，缺省字段回退默认值，避免半截配置导致渲染异常 */
function normalizeConfig(raw: SyncConfig | null | undefined): SyncConfig {
  const base = defaultSyncConfig();
  if (!raw || typeof raw !== "object") return base;
  return {
    enabled: raw.enabled === true,
    endpointUrl: typeof raw.endpointUrl === "string" ? raw.endpointUrl : base.endpointUrl,
    remoteBasePath: typeof raw.remoteBasePath === "string" ? raw.remoteBasePath : base.remoteBasePath,
    username: typeof raw.username === "string" ? raw.username : base.username,
    pollIntervalMinutes: Number.isFinite(raw.pollIntervalMinutes) ? raw.pollIntervalMinutes : base.pollIntervalMinutes,
    syncNotes: raw.syncNotes !== false,
    syncReminders: raw.syncReminders !== false,
    syncClipboardText: raw.syncClipboardText === true,
    syncSharedSettings: raw.syncSharedSettings !== false,
    cardOverrides: raw.cardOverrides && typeof raw.cardOverrides === "object" ? { ...raw.cardOverrides } : {},
  };
}
/** 规范化后端状态，缺失计数归零、缺失暂存列表置空 */
function normalizeStatus(raw: SyncStatus | null | undefined): SyncStatus {
  const base = defaultSyncStatus();
  if (!raw || typeof raw !== "object") return base;
  const stagedCards = Array.isArray(raw.stagedCards) ? raw.stagedCards : [];
  const count = (value: number) => (Number.isFinite(value) ? value : 0);
  return {
    state: typeof raw.state === "string" && raw.state ? raw.state : base.state,
    lastSyncAt: raw.lastSyncAt ?? null,
    lastError: raw.lastError ?? null,
    pulledCount: count(raw.pulledCount),
    pushedCount: count(raw.pushedCount),
    conflictCount: count(raw.conflictCount),
    skippedOversizeCount: count(raw.skippedOversizeCount),
    stagedCardCount: Number.isFinite(raw.stagedCardCount) ? raw.stagedCardCount : stagedCards.length,
    nextRetryAt: raw.nextRetryAt ?? null,
    passwordConfigured: raw.passwordConfigured === true,
    stagedCards,
  };
}
/** 动态打开设置窗口指定页签：预览/测试环境缺少窗口能力时静默忽略 */
async function openSettingsTab(tab: string): Promise<void> {
  try {
    const mod = await import("../shared/ipc");
    await mod.openSettingsWindow(tab);
  } catch {
    // 浏览器预览或部分测试环境未提供设置窗口能力
  }
}
function StatTile({ testId, label, value }: { testId: string; label: string; value: number }) {
  return (
    <div data-testid={testId} className="rounded-xl td-surface-item border td-border-soft px-3 py-2 space-y-0.5">
      <div className={LABEL_CLS}>{label}</div>
      <div className="text-sm font-semibold tabular-nums text-[var(--td-text-primary)]">{value}</div>
    </div>
  );
}
function DomainToggle({
  testId, label, description, checked, disabled, onChange,
}: {
  testId: string; label: string; description: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void;
}) {
  return (
    <label htmlFor={testId} className={`${ROW_CLS} flex items-start gap-3 ${disabled ? "opacity-60" : "cursor-pointer"}`}>
      <input id={testId} data-testid={testId} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="td-checkbox mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1 space-y-0.5">
        <span className="block text-xs font-medium text-[var(--td-text-primary)]">{label}</span>
        <span className={`block ${LABEL_CLS}`}>{description}</span>
      </span>
    </label>
  );
}
function TextField({
  id, label, value, onChange, disabled, type = "text", placeholder,
}: {
  id: string; label: string; value: string; onChange: (value: string) => void; disabled: boolean; type?: string; placeholder?: string;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className={LABEL_CLS}>{label}</label>
      <input
        id={id}
        data-testid={id}
        type={type}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        autoComplete={type === "password" ? "new-password" : undefined}
        onChange={(e) => onChange(e.target.value)}
        className={INPUT_CLS}
      />
    </div>
  );
}
/** 云同步设置面板：连接配置、运行状态、域开关、动态卡片清单与缺失插件云端卡片 */
export function SyncSettingsPanel() {
  const [config, setConfig] = useState<SyncConfig | null>(null);
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [checklist, setChecklist] = useState<SyncChecklistItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  // 当前进行中的操作标识：save / test / clear / run / delete / card:<typeId>
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<StagedCard | null>(null);

  const clearNotices = () => {
    setNotice(null);
    setActionError(null);
  };
  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [nextConfig, nextStatus, nextChecklist] = await Promise.all([
        syncGetConfig(), syncGetStatus(), syncGetChecklist(),
      ]);
      setConfig(normalizeConfig(nextConfig));
      setStatus(normalizeStatus(nextStatus));
      setChecklist(Array.isArray(nextChecklist) ? nextChecklist : []);
    } catch (err) {
      setLoadError(`加载云同步配置失败：${errorMessage(err)}`);
    } finally {
      setLoading(false);
    }
  }, []);
  const refreshStatusAndChecklist = useCallback(async () => {
    try {
      const [nextStatus, nextChecklist] = await Promise.all([syncGetStatus(), syncGetChecklist()]);
      setStatus(normalizeStatus(nextStatus));
      setChecklist(Array.isArray(nextChecklist) ? nextChecklist : []);
    } catch {
      // 事件触发的后台刷新失败不打断当前编辑，保留上一份快照
    }
  }, []);
  useEffect(() => {
    void loadAll();
  }, [loadAll]);
  // 订阅后端同步状态更新事件；卸载后注销监听
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const subscribe = async () => {
      try {
        const fn = await listenSyncUpdated(() => {
          if (!disposed) void refreshStatusAndChecklist();
        });
        if (disposed) fn();
        else unlisten = fn;
      } catch {
        // 浏览器预览环境没有 Tauri 事件通道
      }
    };
    void subscribe();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [refreshStatusAndChecklist]);
  const patchConfig = <K extends keyof SyncConfig>(key: K, value: SyncConfig[K]) => {
    clearNotices();
    setConfig((prev) => (prev ? { ...prev, [key]: value } : prev));
  };
  const handleSave = async () => {
    if (!config || busy) return;
    setBusy("save");
    clearNotices();
    const configToSave = normalizeConfig(config);
    try {
      // 密码输入框留空时不传 password，保持后端已保存的凭据不变
      if (password.length > 0) await syncSaveConfig(configToSave, password);
      else await syncSaveConfig(configToSave);
      setPassword("");
      setNotice("云同步配置已保存");
      await refreshStatusAndChecklist();
    } catch (err) {
      setActionError(redactSecret(`保存失败：${errorMessage(err)}`, password));
    } finally {
      setBusy(null);
    }
  };
  const handleTestConnection = async () => {
    if (!config || busy) return;
    setBusy("test");
    clearNotices();
    const configToTest = normalizeConfig(config);
    try {
      if (password.length > 0) await syncTestConnection(configToTest, password);
      else await syncTestConnection(configToTest);
      setNotice("连接测试成功，远端目录可访问");
    } catch (err) {
      setActionError(redactSecret(`连接测试失败：${errorMessage(err)}`, password));
    } finally {
      setBusy(null);
    }
  };
  const handleClearCredentials = async () => {
    if (busy) return;
    setBusy("clear");
    clearNotices();
    try {
      await syncClearCredentials();
      setPassword("");
      setNotice("已清除本机保存的 WebDAV 密码凭据");
      await refreshStatusAndChecklist();
    } catch (err) {
      setActionError(`清除凭据失败：${errorMessage(err)}`);
    } finally {
      setBusy(null);
    }
  };
  const handleRunNow = async () => {
    if (busy) return;
    setBusy("run");
    clearNotices();
    try {
      const next = await syncRunNow();
      setStatus(normalizeStatus(next));
      setNotice("同步已结束，可查看上方状态与统计");
      await refreshStatusAndChecklist();
    } catch (err) {
      setActionError(redactSecret(`立即同步失败：${errorMessage(err)}`, password));
      await refreshStatusAndChecklist();
    } finally {
      setBusy(null);
    }
  };
  const handleToggleCard = async (item: SyncChecklistItem, checked: boolean) => {
    if (!config || !item.syncable || busy) return;
    const previousConfig = config;
    const nextConfig: SyncConfig = {
      ...config,
      cardOverrides: { ...config.cardOverrides, [item.typeId]: checked },
    };
    setConfig(nextConfig);
    setBusy(`card:${item.typeId}`);
    clearNotices();
    try {
      // 仅提交配置对象，不带 password，避免覆盖已保存的 WebDAV 凭据
      await syncSaveConfig(nextConfig);
      const [nextChecklist, nextStatus] = await Promise.all([syncGetChecklist(), syncGetStatus()]);
      setChecklist(Array.isArray(nextChecklist) ? nextChecklist : []);
      setStatus(normalizeStatus(nextStatus));
    } catch (err) {
      setConfig(previousConfig);
      setActionError(`更新卡片同步状态失败：${errorMessage(err)}`);
    } finally {
      setBusy(null);
    }
  };
  const handleConfirmDelete = async () => {
    if (!pendingDelete || busy) return;
    setBusy("delete");
    clearNotices();
    try {
      const next = await syncDeleteRemoteCard(pendingDelete.shardKey);
      setPendingDelete(null);
      setStatus(normalizeStatus(next));
      setNotice("已删除该云端卡片分片并写入删除标记");
      await refreshStatusAndChecklist();
    } catch (err) {
      setActionError(`删除云端卡片失败：${errorMessage(err)}`);
    } finally {
      setBusy(null);
    }
  };
  const currentStatus = status ?? defaultSyncStatus();
  const stagedCards = currentStatus.stagedCards;
  const plaintextWarning = config ? needsPlaintextWarning(config.endpointUrl) : false;
  const mutating = busy !== null;

  if (loading && !config) {
    return (
      <div data-testid="sync-settings-panel" className="space-y-5">
        <div className={`${SECTION_CLS} flex items-center gap-2 text-xs text-[var(--td-text-muted)]`}>
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>正在加载云同步配置与状态…</span>
        </div>
      </div>
    );
  }

  if (!config) {
    return (
      <div data-testid="sync-settings-panel" className="space-y-5">
        <section className={SECTION_CLS}>
          <div data-testid="sync-load-error" role="alert" className="rounded-xl td-error-surface border td-border-soft px-3.5 py-2 text-xs">
            {loadError ?? "云同步配置暂不可用"}
          </div>
          <button type="button" data-testid="sync-retry-load-btn" onClick={() => void loadAll()} disabled={loading} className={BTN_CLS}>
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>重试加载</span>
          </button>
        </section>
      </div>
    );
  }

  return (
    <div data-testid="sync-settings-panel" className="space-y-5">
      {/* 1. WebDAV 连接与凭据配置 */}
      <section data-testid="sync-connection-section" className={SECTION_CLS}>
        <div className="flex items-start gap-2">
          <Cloud className="w-4 h-4 mt-0.5 text-[var(--td-accent)]" />
          <div className="min-w-0 flex-1 space-y-0.5">
            <h2 className="text-sm font-semibold text-[var(--td-text-primary)]">WebDAV 云同步</h2>
            <p className={LABEL_CLS}>
              将非高敏卡片内容、随笔与提醒在多台设备间增量同步；应用密码仅加密保存在本机凭据库，不写入配置文件。
            </p>
          </div>
        </div>

        <label htmlFor="sync-enabled-checkbox" className={`${ROW_CLS} flex items-center gap-2.5 cursor-pointer`}>
          <input id="sync-enabled-checkbox" data-testid="sync-enabled-checkbox" type="checkbox" checked={config.enabled} disabled={mutating} onChange={(e) => patchConfig("enabled", e.target.checked)} className="td-checkbox shrink-0" />
          <span className="text-xs font-medium text-[var(--td-text-primary)]">启用云同步</span>
          <span className="ml-auto text-[0.6875rem] text-[var(--td-text-muted)]">{config.enabled ? "已启用" : "已停用"}</span>
        </label>

        <div className="space-y-1">
          <TextField id="sync-endpoint-input" label="WebDAV 服务地址" type="url" value={config.endpointUrl} disabled={mutating} placeholder="https://dav.example.com/dav/" onChange={(value) => patchConfig("endpointUrl", value)} />
          {plaintextWarning && (
            <div data-testid="sync-http-warning" className="rounded-lg td-error-surface border td-border-soft px-2.5 py-1.5 text-[0.6875rem] flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
              <span>当前使用明文 HTTP 传输，非本机/内网地址可能被窃听或篡改，建议改用 HTTPS 服务地址。</span>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <TextField id="sync-username-input" label="用户名" value={config.username} disabled={mutating} placeholder="WebDAV 账号" onChange={(value) => patchConfig("username", value)} />
          <TextField id="sync-password-input" label="应用密码" type="password" value={password} disabled={mutating} placeholder={currentStatus.passwordConfigured ? "已配置，留空保持不变" : "请输入应用密码"} onChange={setPassword} />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <TextField id="sync-base-path-input" label="远端根路径" value={config.remoteBasePath} disabled={mutating} placeholder="/deck-pane-sync/v1" onChange={(value) => patchConfig("remoteBasePath", value)} />
          <div className="space-y-1">
            <label htmlFor="sync-poll-select" className={LABEL_CLS}>定时轮询间隔</label>
            <select id="sync-poll-select" data-testid="sync-poll-select" value={config.pollIntervalMinutes} disabled={mutating} onChange={(e) => patchConfig("pollIntervalMinutes", Number(e.target.value))} className={INPUT_CLS}>
              {POLL_OPTIONS.map((minutes) => (
                <option key={minutes} value={minutes}>{minutes === 0 ? "关闭定时轮询（推荐）" : `每 ${minutes} 分钟`}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" data-testid="sync-test-btn" onClick={() => void handleTestConnection()} disabled={mutating} className={BTN_CLS}>
            {busy === "test" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wifi className="w-3.5 h-3.5" />}
            <span>{busy === "test" ? "测试中…" : "测试连接"}</span>
          </button>
          <button type="button" data-testid="sync-save-btn" onClick={() => void handleSave()} disabled={mutating} className={BTN_PRIMARY_CLS}>
            {busy === "save" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Cloud className="w-3.5 h-3.5" />}
            <span>{busy === "save" ? "保存中…" : "保存配置"}</span>
          </button>
          <button type="button" data-testid="sync-clear-credentials-btn" onClick={() => void handleClearCredentials()} disabled={mutating} className={BTN_CLS}>
            <Trash2 className="w-3.5 h-3.5" />
            <span>{busy === "clear" ? "清除中…" : "清除凭据"}</span>
          </button>
        </div>

        {notice && (
          <div data-testid="sync-notice" className="rounded-xl td-success-surface border td-border-soft px-3.5 py-2 text-xs">{notice}</div>
        )}
        {actionError && !pendingDelete && (
          <div data-testid="sync-action-error" role="alert" className="rounded-xl td-error-surface border td-border-soft px-3.5 py-2 text-xs">{actionError}</div>
        )}
      </section>

      {/* 2. 运行状态与统计 */}
      <section data-testid="sync-status-section" className={SECTION_CLS}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-[var(--td-text-primary)]">同步状态</h3>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--td-text-primary)] pt-1">
              <span data-testid="sync-status-state">状态：{STATE_LABELS[currentStatus.state] ?? currentStatus.state}</span>
              <span data-testid="sync-last-sync-at" className="text-[var(--td-text-muted)]">上次同步：{formatDateTime(currentStatus.lastSyncAt)}</span>
              {currentStatus.nextRetryAt && (
                <span data-testid="sync-next-retry" className="text-[var(--td-text-muted)]">下次重试：{formatDateTime(currentStatus.nextRetryAt)}</span>
              )}
            </div>
          </div>
          <button type="button" data-testid="sync-run-now-btn" onClick={() => void handleRunNow()} disabled={mutating} className={BTN_PRIMARY_CLS}>
            {busy === "run" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            <span>{busy === "run" ? "同步中…" : "立即同步"}</span>
          </button>
        </div>

        {currentStatus.lastError && (
          <div data-testid="sync-status-error" role="alert" className="rounded-xl td-error-surface border td-border-soft px-3.5 py-2 text-xs">
            最近一次同步错误：{redactSecret(currentStatus.lastError, password)}
          </div>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <StatTile testId="sync-stat-pulled" label="拉取变更" value={currentStatus.pulledCount} />
          <StatTile testId="sync-stat-pushed" label="推送变更" value={currentStatus.pushedCount} />
          <StatTile testId="sync-stat-conflicts" label="冲突副本" value={currentStatus.conflictCount} />
          <StatTile testId="sync-stat-skipped-oversize" label="跳过超大文本" value={currentStatus.skippedOversizeCount} />
        </div>
      </section>

      {/* 3. 同步内容与动态卡片清单 */}
      <section data-testid="sync-content-section" className={SECTION_CLS}>
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold text-[var(--td-text-primary)]">同步内容</h3>
          <p className={LABEL_CLS}>按域控制同步范围；卡片清单根据本机已安装插件与云端已知卡片实时汇总，勾选后立即保存。</p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <DomainToggle testId="sync-domain-notes" label="随笔正文" description="同步 notes 原文与冲突副本；随笔卡片实例由下方 notes 清单项控制" checked={config.syncNotes} disabled={mutating} onChange={(checked) => patchConfig("syncNotes", checked)} />
          <DomainToggle testId="sync-domain-reminders" label="提醒规则" description="同步提醒规则与完成/跳过状态，落地时按来源卡片自动重映射" checked={config.syncReminders} disabled={mutating} onChange={(checked) => patchConfig("syncReminders", checked)} />
          <DomainToggle testId="sync-domain-clipboard" label="剪贴板文本/链接" description="仅同步文本与链接（单条不超过 256 KB），不同步图片" checked={config.syncClipboardText} disabled={mutating} onChange={(checked) => patchConfig("syncClipboardText", checked)} />
          <DomainToggle testId="sync-domain-shared-settings" label="偏好设置" description="仅同步字体、透明度、抽屉与提醒默认值等安全白名单字段" checked={config.syncSharedSettings} disabled={mutating} onChange={(checked) => patchConfig("syncSharedSettings", checked)} />
        </div>

        {config.syncClipboardText && (
          <div data-testid="sync-clipboard-privacy-notice" role="note" className="rounded-xl td-error-surface border td-border-soft px-3.5 py-2 text-xs flex items-start gap-2">
            <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-px" />
            <span>剪贴板文本可能包含验证码、临时密码等敏感内容；当前一期未启用端到端加密（E2EE），请仅在可信设备与可信 WebDAV 服务上开启。</span>
          </div>
        )}

        <div className="pt-3 border-t td-border-subtle space-y-2.5">
          <div className="space-y-0.5">
            <h4 className="text-xs font-semibold text-[var(--td-text-primary)]">动态卡片清单</h4>
            <p className={LABEL_CLS}>随笔卡片实例（notes）仅控制卡片本身；随笔正文是否同步由上方「随笔正文」域开关独立控制。</p>
          </div>
          {checklist.length === 0 ? (
            <div className={`${ROW_CLS} text-xs text-[var(--td-text-muted)]`}>暂无可用卡片类型</div>
          ) : (
            <div className="space-y-2">
              {checklist.map((item) => (
                <label key={item.typeId} data-testid={`sync-checklist-row-${item.typeId}`} className={`${ROW_CLS} flex items-start gap-3 ${item.syncable ? "cursor-pointer" : "opacity-70 cursor-not-allowed"}`}>
                  <input type="checkbox" data-testid={`sync-card-checkbox-${item.typeId}`} checked={item.effectiveEnabled} disabled={!item.syncable || mutating} onChange={(e) => void handleToggleCard(item, e.target.checked)} className="td-checkbox mt-0.5 shrink-0" />
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-[var(--td-text-primary)]">{item.title}</span>
                      <span className={TAG_CLS}>{ORIGIN_LABELS[item.origin] ?? item.origin}</span>
                      {!item.installed && <span className="text-[0.625rem] rounded px-1.5 py-px td-error-surface text-[var(--td-text-muted)]">未安装插件</span>}
                      {item.unique && <span className={TAG_CLS}>唯一卡片</span>}
                      <span className="text-[0.625rem] text-[var(--td-text-muted)]">{item.effectiveEnabled ? "已启用同步" : "未启用同步"}{item.overridden ? " · 已手动设置" : ""}</span>
                    </span>
                    <span className="block text-[0.625rem] font-mono text-[var(--td-text-muted)] truncate">{item.typeId}</span>
                    {!item.syncable && (
                      <span data-testid={`sync-card-reason-${item.typeId}`} className="block text-[0.6875rem] text-[var(--td-text-muted)]">{item.reason || "该卡片不支持参与云同步"}</span>
                    )}
                  </span>
                </label>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 4. 缺少插件的云端卡片（仅非空时展示） */}
      {stagedCards.length > 0 && (
        <section data-testid="sync-staged-section" className={SECTION_CLS}>
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-[var(--td-text-primary)]">缺少插件的云端卡片（{stagedCards.length}）</h3>
            <p className={LABEL_CLS}>这些卡片已暂存在本机且不占用桌面槽位，安装对应插件后会自动激活合并；卸载插件不会自动删除云端数据。</p>
          </div>
          <div className="space-y-2">
            {stagedCards.map((card) => (
              <div key={card.shardKey} data-testid={`sync-staged-row-${card.cardId}`} className={`${ROW_CLS} flex flex-wrap items-center justify-between gap-3`}>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-[var(--td-text-primary)]">{card.title}</span>
                    {card.unique && <span className={TAG_CLS}>唯一卡片</span>}
                  </div>
                  <div className="text-[0.625rem] font-mono text-[var(--td-text-muted)] truncate">typeId：{card.cardTypeId}</div>
                  <div className={LABEL_CLS}>来源设备：{card.sourceDeviceId} · 更新于 {formatDateTime(card.updatedAt)}</div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" data-testid={`sync-staged-market-${card.cardId}`} onClick={() => void openSettingsTab("plugins")} className={BTN_CLS}>
                    <Cloud className="w-3.5 h-3.5" />
                    <span>前往插件市场</span>
                  </button>
                  <button type="button" data-testid={`sync-staged-delete-${card.cardId}`} onClick={() => { clearNotices(); setPendingDelete(card); }} className={BTN_DANGER_CLS}>
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>删除云端数据</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 删除云端卡片二次确认弹窗：根节点声明桌面命中区 */}
      {pendingDelete && (
        <div data-testid="sync-delete-confirm-modal" data-hit-region="modal" role="dialog" aria-modal="true" className="fixed inset-0 z-[90] flex items-center justify-center td-backdrop p-4">
          <div className="w-full max-w-md rounded-2xl border td-border-soft td-surface shadow-2xl p-5 space-y-4 text-[var(--td-text-primary)]">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-[var(--td-danger)]" />
                <h3 className="text-sm font-semibold">确认删除云端卡片数据？</h3>
              </div>
              <button type="button" data-testid="sync-delete-close-btn" aria-label="关闭确认弹窗" onClick={() => setPendingDelete(null)} disabled={busy === "delete"} className="w-7 h-7 rounded-lg td-surface-hover text-xs">×</button>
            </div>
            <p className="text-xs leading-relaxed text-[var(--td-text-primary)]">
              即将删除云端卡片「{pendingDelete.title}」（{pendingDelete.cardTypeId}）的分片数据并写入删除标记。
              <strong>该操作会影响全部同步设备</strong>，其他设备上对应的云端卡片也会被移除，且无法自动恢复。
            </p>
            {actionError && (
              <div data-testid="sync-delete-error" role="alert" className="rounded-xl td-error-surface border td-border-soft px-3 py-2 text-xs">{actionError}</div>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" data-testid="sync-delete-cancel-btn" onClick={() => setPendingDelete(null)} disabled={busy === "delete"} className={BTN_CLS}>取消</button>
              <button type="button" data-testid="sync-delete-confirm-btn" onClick={() => void handleConfirmDelete()} disabled={busy === "delete"} className={BTN_DANGER_CLS}>
                {busy === "delete" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                <span>{busy === "delete" ? "删除中…" : "确认删除云端数据"}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
