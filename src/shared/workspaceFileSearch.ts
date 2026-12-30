import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { validWorkspacePath } from "./workspaceEntries";

type Entry = { path: string; folder: boolean };
export type IndexSummary = { root: string; count: number; partial: boolean };
export const engineNames = {
  auto: "自动选择",
  everything: "Everything",
  windows: "Windows Search",
  folder: "指定目录",
};
export type EngineMode = keyof typeof engineNames;
type Engine = Exclude<EngineMode, "auto">;
type Provider = (engine: Engine, query: string) => Promise<Entry[]>;
const provider: Provider = (engine, query) => invoke("query_workspace_engine", { engine, query });
const modeKey = "td.search.engine.v1";
const accessKey = (id: string) => "td.search.services.v1." + id;
const refreshKey = "td.search.refresh.v1";

function isMode(value: unknown): value is EngineMode {
  return typeof value === "string" && Object.hasOwn(engineNames, value);
}

// 全部主题共享一份本机偏好。保留旧授权键，避免把某个工作区的权限扩展到其他插件。
export function currentEngine(): EngineMode {
  const value = localStorage.getItem(modeKey);
  return isMode(value) ? value : "auto";
}

export function setEngine(mode: EngineMode) {
  localStorage.setItem(modeKey, mode);
}

export function canSearch(pluginId: string) {
  return localStorage.getItem(accessKey(pluginId)) === "yes";
}

export function setSearchAccess(pluginId: string, enabled: boolean) {
  if (enabled) localStorage.setItem(accessKey(pluginId), "yes");
  else localStorage.removeItem(accessKey(pluginId));
}

export function migrateSearchMode(pluginId: string, config: Record<string, unknown>) {
  if (pluginId !== "custom.amber-orbit") return;
  const legacy = (config.orbit as { preferences?: { searchEngine?: unknown } } | undefined)?.preferences?.searchEngine;
  try {
    if (isMode(legacy) && localStorage.getItem(modeKey) === null) setEngine(legacy);
  } catch { /* 存储不可用时仍允许加载工作区，查询保持关闭。 */ }
}

export function refreshSearchServices() {
  localStorage.setItem(refreshKey, String(Date.now()));
}

let epoch = 0;
export function watchSearchSettings(pluginId: string, changed: () => void) {
  let disposed = false;
  const notify = () => {
    if (disposed) return;
    epoch++;
    changed();
  };
  const onStorage = ({ key }: StorageEvent) => {
    if (!key || key === modeKey || key === accessKey(pluginId) || key === refreshKey) notify();
  };
  window.addEventListener("storage", onStorage);
  const subscription = listen("search:index-changed", notify).catch(() => undefined);
  return () => {
    disposed = true;
    window.removeEventListener("storage", onStorage);
    void subscription.then(stop => stop?.());
  };
}

export async function detectServices(run: Provider = provider) {
  const services = ["everything", "windows"] as const;
  const detected = await Promise.all(services.map(async engine => {
    try { await run(engine, ""); return engine; }
    catch { return null; }
  }));
  return detected.filter(engine => engine !== null);
}

export const folderIndex = {
  status: () => invoke<IndexSummary | null>("workspace_file_index_status"),
  pick: () => invoke<IndexSummary | null>("pick_workspace_file_index"),
  clear: () => invoke<void>("clear_workspace_file_index"),
};

// 工作区只能传关键词。引擎、授权、目录选择与清除全部由宿主决定。
export function createWorkspaceFileSearch(pluginId: string, run: Provider = provider) {
  let revision = 0;
  let cache: { epoch: number; until: number; result: Promise<Engine> } | undefined;
  function autoEngine() {
    if (!cache || cache.epoch !== epoch || cache.until <= Date.now()) {
      cache = { epoch, until: Date.now() + 15000, result: detectServices(run).then(ids => ids[0] ?? "folder") };
    }
    return cache.result;
  }
  return async ({ target, query }: Record<string, unknown>) => {
    if (target !== "workspace.files.query") throw new Error("不支持的工作区读取目标");
    const request = ++revision;
    const version = epoch;
    const mode = currentEngine();
    const empty = (hint: string, id: EngineMode = mode) => ({ engineLabel: engineNames[id], items: [], hint });
    if (!canSearch(pluginId)) return empty("请在全局设置的「本机搜索」中允许此工作区访问搜索结果");
    const isCurrent = () => request === revision && version === epoch && mode === currentEngine() && canSearch(pluginId);
    const id = mode === "auto" ? await autoEngine() : mode;
    if (!isCurrent()) return empty("搜索设置已变更");
    const text = typeof query === "string" ? query.trim().slice(0, 256) : "";
    if (!text && id !== "folder") return empty("", id);
    try {
      const entries = await run(id, text);
      if (!isCurrent()) return empty("搜索设置已变更");
      if (!text) return empty("", id);
      const items = entries.slice(0, 30).filter(item => validWorkspacePath(item.path, true))
        .map(({ path, folder }) => ({
          name: path.slice(Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")) + 1),
          path, folder, revealOnly: !validWorkspacePath(path, folder),
        }));
      return { engineLabel: engineNames[id], items, hint: "" };
    } catch (error) {
      cache = undefined;
      return empty(typeof error === "string" ? error : engineNames[id] + " 暂不可用，请在全局设置中重新检测", id);
    }
  };
}
