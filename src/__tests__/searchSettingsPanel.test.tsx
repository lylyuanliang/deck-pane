import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { SearchSettingsPanel } from "../components/SearchSettingsPanel";
import { currentEngine, canSearch } from "../shared/workspaceFileSearch";
import { resolveSettingsRoute } from "../shared/settingsNav";
import type { LoadedPlugin } from "../shared/ipc";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const plugin = {
  pluginDir: "plugins/demo",
  manifest: {
    id: "demo", name: "示例", version: "1.0.0", apiVersion: "1.0", permissions: ["fs.read"],
    contributes: { workspaceLayouts: [{
      layoutId: "demo.layout", name: "示例", apiVersion: 1, rendering: "sandbox", entry: "index.html",
    }] },
  },
} as LoadedPlugin;

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.resetAllMocks();
});

it("全局设置展示服务状态，保存引擎和独立授权，目录取消保留原索引", async () => {
  expect(resolveSettingsRoute("search")).toEqual({ tab: "search" });
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === "query_workspace_engine" && (args as {engine:string}).engine === "windows") throw Error();
    return null;
  });
  render(<SearchSettingsPanel plugins={[plugin]} activePluginId="demo" />);
  expect(await screen.findByText("优先使用 Everything")).toBeInTheDocument();
  expect(screen.getByText("未检测到可用服务")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("radio", { name: "Everything" }));
  expect(currentEngine()).toBe("everything");
  expect(canSearch("demo")).toBe(false);
  const permission = screen.getByRole("checkbox", { name: "允许 示例 搜索本机" });
  fireEvent.click(permission);
  expect(canSearch("demo")).toBe(true);
  fireEvent.click(permission);
  expect(canSearch("demo")).toBe(false);
  fireEvent.click(screen.getByRole("radio", { name: "指定目录" }));
  vi.mocked(invoke).mockResolvedValueOnce({ root: "D:/示例", count: 2, partial: true });
  fireEvent.click(screen.getByText("选择目录"));
  expect(await screen.findByText("D:/示例")).toBeInTheDocument();
  expect(invoke).toHaveBeenLastCalledWith("pick_workspace_file_index");
  fireEvent.click(screen.getByText("重新选择目录"));
  expect(await screen.findByText("重新选择目录")).toBeEnabled();
  expect(screen.getByText("已索引 2 项")).toBeInTheDocument();
  fireEvent.click(screen.getByText("清除索引"));
  expect(await screen.findByText("尚未选择目录")).toBeInTheDocument();
  expect(invoke).toHaveBeenLastCalledWith("clear_workspace_file_index");
});
