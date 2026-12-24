// WebDAV 云同步前后端 IPC 类型契约与命令封装（含浏览器预览降级保护）
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "@tauri-apps/api/event";
import type { SyncConfig } from "./types";

export type { CardSyncSpec, SyncConfig } from "./types";

/** 动态卡片同步清单项（镜像 Rust `SyncChecklistItem`） */
export interface SyncChecklistItem {
  typeId: string;
  title: string;
  /** 来源类别："core" | "builtin" | "plugin" | "remote" */
  origin: string;
  installed: boolean;
  unique: boolean;
  syncable: boolean;
  defaultEnabled: boolean;
  effectiveEnabled: boolean;
  overridden: boolean;
  reason?: string | null;
}

/** 缺失插件而暂存在本机的云端卡片摘要（镜像 Rust `StagedCard`） */
export interface StagedCard {
  shardKey: string;
  cardId: string;
  cardTypeId: string;
  title: string;
  unique: boolean;
  sourceDeviceId: string;
  updatedAt: string;
  payload: unknown;
}

/** 云同步运行状态（镜像 Rust `SyncStatus`；仅含密码是否已配置标记，不含密码内容） */
export interface SyncStatus {
  /** 状态取值："idle" | "syncing" | "ok" | "error" | "disabled" */
  state: string;
  lastSyncAt?: string | null;
  lastError?: string | null;
  pulledCount: number;
  pushedCount: number;
  conflictCount: number;
  skippedOversizeCount: number;
  stagedCardCount: number;
  nextRetryAt?: string | null;
  passwordConfigured: boolean;
  stagedCards: StagedCard[];
}

/** 默认云同步配置（与 Rust `SyncConfig::default` 保持一致） */
export function defaultSyncConfig(): SyncConfig {
  return {
    enabled: false,
    endpointUrl: "",
    remoteBasePath: "/deck-pane-sync/v1",
    username: "",
    pollIntervalMinutes: 0,
    syncNotes: true,
    syncReminders: true,
    syncClipboardText: false,
    syncSharedSettings: true,
    cardOverrides: {},
  };
}

/** 默认云同步状态（用于浏览器预览与测试降级） */
export function defaultSyncStatus(): SyncStatus {
  return {
    state: "disabled",
    lastSyncAt: null,
    lastError: null,
    pulledCount: 0,
    pushedCount: 0,
    conflictCount: 0,
    skippedOversizeCount: 0,
    stagedCardCount: 0,
    nextRetryAt: null,
    passwordConfigured: false,
    stagedCards: [],
  };
}

/** 本地探测是否运行在 Tauri 环境，避免与 ipc.ts 形成运行时循环依赖 */
function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** 统一安全调用 Tauri invoke，在浏览器预览环境返回降级结果 */
async function safeSyncInvoke<T>(
  command: string,
  args: Record<string, unknown> | undefined,
  fallback: () => T,
): Promise<T> {
  if (!isTauriRuntime()) {
    return fallback();
  }
  if (args === undefined) {
    return invoke<T>(command);
  }
  return invoke<T>(command, args);
}

/** 构造带可选密码的参数：密码留空时完全省略 password 字段，保持已存凭据不变 */
function buildConfigArgs(
  config: SyncConfig,
  password?: string,
): Record<string, unknown> {
  const args: Record<string, unknown> = { config };
  if (typeof password === "string" && password.length > 0) {
    args.password = password;
  }
  return args;
}

/** 读取云同步配置（不含密码） */
export function syncGetConfig(): Promise<SyncConfig> {
  return safeSyncInvoke("sync_get_config", undefined, defaultSyncConfig);
}

/** 保存云同步配置；仅当密码非空时附带 password 字段，留空表示保持原密码 */
export function syncSaveConfig(config: SyncConfig, password?: string): Promise<void> {
  return safeSyncInvoke(
    "sync_save_config",
    buildConfigArgs(config, password),
    () => undefined,
  );
}

/** 清除本机保存的 WebDAV 密码凭据 */
export function syncClearCredentials(): Promise<void> {
  return safeSyncInvoke("sync_clear_credentials", undefined, () => undefined);
}

/** 测试 WebDAV 连接与远端目录可写性（浏览器预览环境明确报错而非假装成功） */
export function syncTestConnection(config: SyncConfig, password?: string): Promise<void> {
  return safeSyncInvoke(
    "sync_test_connection",
    buildConfigArgs(config, password),
    () => {
      throw new Error("当前为浏览器预览环境，暂不支持测试 WebDAV 连接");
    },
  );
}

/** 读取云同步运行状态 */
export function syncGetStatus(): Promise<SyncStatus> {
  return safeSyncInvoke("sync_get_status", undefined, defaultSyncStatus);
}

/** 立即执行一次同步并返回最新状态 */
export function syncRunNow(): Promise<SyncStatus> {
  return safeSyncInvoke("sync_run_now", undefined, defaultSyncStatus);
}

/** 读取动态卡片同步清单 */
export function syncGetChecklist(): Promise<SyncChecklistItem[]> {
  return safeSyncInvoke("sync_get_checklist", undefined, () => []);
}

/** 显式删除指定分片的云端卡片（后端写入删除墓碑） */
export function syncDeleteRemoteCard(shardKey: string): Promise<SyncStatus> {
  return safeSyncInvoke("sync_delete_remote_card", { shardKey }, defaultSyncStatus);
}

/** 监听云同步状态更新事件；浏览器预览环境返回空注销函数 */
export async function listenSyncUpdated(
  handler: (status?: SyncStatus | null) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<SyncStatus | null>("state:sync-updated", (evt) => {
    handler(evt.payload);
  });
}
