import { useEffect, useState } from "react";
import { FolderSearch, Monitor, RefreshCw, Search, WandSparkles } from "lucide-react";
import type { LoadedPlugin } from "../shared/ipc";
import {
  canSearch, currentEngine, detectServices, engineNames, folderIndex, refreshSearchServices,
  setEngine, setSearchAccess, type EngineMode, type IndexSummary,
} from "../shared/workspaceFileSearch";

const choices = [
  { id: "auto", Icon: WandSparkles },
  { id: "everything", Icon: Search },
  { id: "windows", Icon: Monitor },
  { id: "folder", Icon: FolderSearch },
] as const;
const section = "td-surface border td-border-soft rounded-2xl p-4 space-y-3 text-[var(--td-text-primary)]";
const button = "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs td-surface-hover border td-border-soft disabled:opacity-50";
const detail = "text-xs leading-5 text-[var(--td-text-secondary)]";

function SearchAccess({ plugin, active }: { plugin: LoadedPlugin; active: boolean }) {
  const { id, name } = plugin.manifest;
  const [enabled, setEnabled] = useState(() => canSearch(id));
  return (
    <label className="flex items-center gap-3 td-surface-item px-3 py-2 rounded-xl cursor-pointer">
      <span className="min-w-0 flex-1">
        <span className="text-sm font-medium">{name}</span>
        {active && <span className="ml-2 text-xs text-[var(--td-accent)]">当前使用</span>}
        <span className={"block truncate " + detail}>{id}</span>
      </span>
      <input type="checkbox" className="w-4 h-4 accent-[var(--td-accent)]" aria-label={"允许 " + name + " 搜索本机"}
        checked={enabled} onChange={event => {
          setSearchAccess(id, event.target.checked);
          setEnabled(event.target.checked);
        }} />
    </label>
  );
}

export function SearchSettingsPanel({ plugins, activePluginId }: { plugins: LoadedPlugin[]; activePluginId?: string }) {
  const [mode, select] = useState(currentEngine);
  const [services, setServices] = useState<readonly string[]>([]);
  const [index, setIndex] = useState<IndexSummary | null>(null);
  const [busy, setBusy] = useState<"detect" | "pick" | "clear" | null>("detect");
  const [error, setError] = useState("");
  const workspaces = plugins.filter(({ manifest }) =>
    manifest.permissions?.includes("fs.read") && manifest.contributes?.workspaceLayouts?.some(l => l.rendering === "sandbox"));

  function choose(id: EngineMode) {
    setEngine(id);
    select(id);
  }

  async function detect(manual: boolean) {
    setBusy("detect");
    setError("");
    try {
      const [available, snapshot] = await Promise.all([detectServices(), folderIndex.status()]);
      setServices(available);
      setIndex(snapshot);
      if (manual) refreshSearchServices();
    } catch {
      setError("无法读取搜索状态，请重新检测。");
    } finally {
      setBusy(null);
    }
  }

  useEffect(() => { void detect(false); }, []);

  async function manageIndex(action: "pick" | "clear") {
    setBusy(action);
    setError("");
    try {
      if (action === "clear") {
        await folderIndex.clear();
        setIndex(null);
      } else {
        const next = await folderIndex.pick();
        if (next) {
          setIndex(next);
          choose("folder");
        }
      }
    } catch (reason) {
      setError(typeof reason === "string" ? reason : "操作失败，已保留原有索引。");
    } finally {
      setBusy(null);
    }
  }

  function status(id: EngineMode) {
    if (busy === "detect") return "正在检测…";
    if (id === "folder") return index ? "已索引 " + index.count + " 项" : "尚未选择目录";
    if (id === "auto") return services[0] ? "优先使用 " + engineNames[services[0] as EngineMode]
      : index ? "使用指定目录" : "暂无可用引擎";
    return services.includes(id) ? "服务可用" : "未检测到可用服务";
  }

  return (
    <>
      <section className={section}>
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">本机搜索引擎</h2>
          <button type="button" className={button} disabled={!!busy} onClick={() => void detect(true)}>
            <RefreshCw size={13} className={busy === "detect" ? "animate-spin" : ""} />重新检测
          </button>
        </div>
        <p className={detail}>所有工作区共用此设置，选择后立即生效。Ctrl+F 先显示工作区结果，下方显示本机文件。</p>
        <div className="grid grid-cols-2 gap-2">
          {choices.map(({ id, Icon }) => (
            <label key={id} className={"flex items-center gap-3 p-3 rounded-xl border cursor-pointer td-surface-item "
              + (mode === id ? "border-[var(--td-accent)]" : "td-border-soft")}>
              <Icon size={18} className="shrink-0 text-[var(--td-accent)]" />
              <span className="flex-1">
                <span className="block text-sm font-medium">{engineNames[id]}</span>
                <span className={detail}>{status(id)}</span>
              </span>
              <input type="radio" name="search-engine" aria-label={engineNames[id]} checked={mode === id}
                className="accent-[var(--td-accent)]" onChange={() => choose(id)} />
            </label>
          ))}
        </div>
        <p className={detail}>自动选择依次检测 Everything、Windows Search，均不可用时使用已索引的目录。</p>
        {(mode === "folder" || mode === "auto" || index) && (
          <div className="border-t td-border-soft pt-3 space-y-2">
            {index && <div className="truncate text-sm" title={index.root}>{index.root}</div>}
            <p className={detail}>{index?.partial && "部分文件未能收录。"}选择目录后切换到目录搜索。仅索引名称和路径，重启应用后需重新选择。</p>
            <div className="flex gap-2">
              <button type="button" disabled={!!busy} className={button} onClick={() => void manageIndex("pick")}>
                {busy === "pick" ? "正在建立索引…" : index ? "重新选择目录" : "选择目录"}
              </button>
              {index && <button type="button" disabled={!!busy} className={button} onClick={() => void manageIndex("clear")}>清除索引</button>}
            </div>
          </div>
        )}
        {error && <p role="alert" className={detail}>{error}</p>}
      </section>
      <section className={section}>
        <h2 className="text-sm font-semibold">工作区访问权限</h2>
        <p className={detail}>允许后，该插件可按关键词获取本机文件名和完整路径。取消勾选即可撤销，不影响工作区内搜索。</p>
        {workspaces.map(plugin => <SearchAccess key={plugin.manifest.id} plugin={plugin} active={plugin.manifest.id === activePluginId} />)}
        {!workspaces.length && <p className={detail}>暂无支持本机搜索的工作区插件。</p>}
      </section>
    </>
  );
}
