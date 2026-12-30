import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canSearch, createWorkspaceFileSearch, currentEngine, migrateSearchMode, setEngine, setSearchAccess, watchSearchSettings,
} from "../shared/workspaceFileSearch";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
const find = (query: string) => ({ target: "workspace.files.query", query });
const sample = { path: "D:\\资料\\设计.pdf", folder: false };

afterEach(() => localStorage.clear());

describe("宿主本机搜索", () => {
  it("只迁移一次琥珀保存的合法引擎，不扩大工作区授权", () => {
    const legacy = (searchEngine: string) => ({ orbit: { preferences: { searchEngine } } });
    localStorage.setItem("td.search.services.v1.custom.amber-orbit", "yes");
    migrateSearchMode("demo", legacy("windows"));
    migrateSearchMode("custom.amber-orbit", legacy("constructor"));
    expect(currentEngine()).toBe("auto");
    migrateSearchMode("custom.amber-orbit", legacy("everything"));
    expect(currentEngine()).toBe("everything");
    setEngine("windows");
    migrateSearchMode("custom.amber-orbit", legacy("everything"));
    expect(currentEngine()).toBe("windows");
    expect(canSearch("custom.amber-orbit")).toBe(true);
    expect(canSearch("demo")).toBe(false);
  });

  it("不同工作区共享选择，仅授权的工作区能查询，不能覆盖引擎或传入目录", async () => {
    const run = vi.fn(async () => [sample]);
    const read = createWorkspaceFileSearch("demo", run);
    const other = createWorkspaceFileSearch("other", run);
    setSearchAccess("demo", true);
    setEngine("windows");
    expect(await other(find("设计"))).toMatchObject({ engineLabel: "Windows Search", items: [] });
    await read(find(" "));
    expect(run).not.toHaveBeenCalled();
    expect(await read({ ...find(" 设计 "), engine: "everything", root: "E:\\" })).toMatchObject({ items: [{name:"设计.pdf"}] });
    expect(run).toHaveBeenCalledWith("windows", "设计");
    setEngine("folder");
    setSearchAccess("other", true);
    await other(find("图"));
    expect(run).toHaveBeenLastCalledWith("folder", "图");
    expect((await read(find(""))).items).toEqual([]);
  });

  it("撤销权限或切换模式会丢弃迟到的结果", async () => {
    setEngine("everything");
    setSearchAccess("demo", true);
    const read = createWorkspaceFileSearch("demo", async () => [sample]);
    const first = read(find("设计"));
    setSearchAccess("demo", false);
    expect((await first).items).toEqual([]);
    setSearchAccess("demo", true);
    const second = read(find("设计"));
    setEngine("windows");
    expect((await second).items).toEqual([]);
  });

  it("自动模式缓存服务状态，收到本机设置变更后重新检测并回退到目录", async () => {
    setSearchAccess("demo", true);
    const available = new Set(["everything", "windows", "folder"]);
    const run = vi.fn(async (engine: string) => {
      if (!available.has(engine)) throw new Error("不可用");
      return [sample];
    });
    const read = createWorkspaceFileSearch("demo", run);
    const changed = vi.fn();
    const stop = watchSearchSettings("demo", changed);
    const refresh = () => window.dispatchEvent(new StorageEvent("storage", { key: "td.search.refresh.v1" }));
    try {
      expect((await read(find(""))).engineLabel).toBe("Everything");
      expect((await read(find("图"))).engineLabel).toBe("Everything");
      expect(run).toHaveBeenCalledTimes(3);
      window.dispatchEvent(new StorageEvent("storage", { key: "td.search.services.v1.other" }));
      expect(changed).not.toHaveBeenCalled();
      available.delete("everything");
      refresh();
      expect((await read(find("图"))).engineLabel).toBe("Windows Search");
      available.delete("windows");
      refresh();
      expect((await read(find("图"))).engineLabel).toBe("指定目录");
    } finally { stop(); }
    refresh();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("手动选择失败仅提示一次，不切换引擎或自动重试", async () => {
    setSearchAccess("demo", true);
    setEngine("folder");
    const run = vi.fn().mockRejectedValue("请先在全局设置中选择目录");
    const read = createWorkspaceFileSearch("demo", run);
    expect(await read(find("文档"))).toMatchObject({ items: [], hint: "请先在全局设置中选择目录" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(currentEngine()).toBe("folder");
  });

  it("过滤无效路径，脚本只能定位，最多显示 30 条结果", async () => {
    setEngine("everything");
    setSearchAccess("demo", true);
    const entries = [
      { path: "相对路径", folder: false }, { path: "D:\\设计.cmd", folder: false },
      ...Array.from({ length: 40 }, (_, i) => ({ path: "D:\\资料\\" + i + ".pdf", folder: false })),
    ];
    const read = createWorkspaceFileSearch("demo", async () => entries);
    const { items } = await read(find("设计"));
    expect(items[0]).toMatchObject({ name: "设计.cmd", revealOnly: true });
    expect(items.length).toBeLessThanOrEqual(30);
  });
});
