// 已安装插件列表分类与折叠交互测试
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginInstalledList } from "../components/PluginInstalledList";
import type { LoadedPlugin } from "../shared/ipc";

afterEach(cleanup);

function makePlugin(overrides: Partial<LoadedPlugin> & { id: string; name: string }): LoadedPlugin {
  return {
    pluginDir: `/plugins/${overrides.id}`,
    source: overrides.source ?? "user",
    themes: overrides.themes ?? [],
    manifest: {
      apiVersion: "1.0",
      id: overrides.id,
      name: overrides.name,
      version: "1.0.0",
      permissions: [],
      contributes: {},
      ...(overrides.manifest ?? {}),
    },
  };
}

describe("PluginInstalledList 分类展示", () => {
  it("扩展插件默认展开，应用自带（内置插件 + 基础卡片）默认折叠且可展开", () => {
    const onToggle = vi.fn();
    const marketPlugin = makePlugin({ id: "custom.weather", name: "天气卡片", source: "user" });
    const devPlugin = makePlugin({ id: "dev.sample", name: "本地示例", source: "dev" });
    const builtinPlugin = makePlugin({ id: "builtin.todo", name: "快捷待办清单", source: "builtin" });

    render(
      <PluginInstalledList
        plugins={[marketPlugin, devPlugin, builtinPlugin]}
        enabledPlugins={["custom.weather", "builtin.todo"]}
        onToggle={onToggle}
        onUninstall={vi.fn()}
      />,
    );

    const externalSection = screen.getByTestId("plugin-group-external");
    expect(within(externalSection).getByTestId("plugin-row-custom.weather")).toBeVisible();
    expect(within(externalSection).getByTestId("plugin-row-dev.sample")).toBeVisible();
    expect(within(externalSection).queryByTestId("plugin-row-builtin.todo")).toBeNull();

    // 应用自带默认折叠
    const toggleBtn = screen.getByTestId("plugin-group-builtin-toggle");
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(toggleBtn).toHaveTextContent("应用自带");
    expect(screen.queryByTestId("plugin-row-builtin.todo")).toBeNull();
    expect(screen.queryByTestId("core-card-row-notes")).toBeNull();

    // 展开后可见内置插件与核心卡片（不含已废弃的 folder_mirror）
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    const builtinSection = screen.getByTestId("plugin-group-builtin");
    expect(within(builtinSection).getByTestId("plugin-row-builtin.todo")).toBeVisible();
    expect(within(builtinSection).getByTestId("plugin-bundled-builtin.todo")).toHaveTextContent("随应用分发");
    expect(within(builtinSection).getByTestId("core-card-row-container")).toBeVisible();
    expect(within(builtinSection).getByTestId("core-card-row-notes")).toHaveTextContent("随笔速记");
    expect(within(builtinSection).getByTestId("core-card-row-vault")).toBeVisible();
    expect(within(builtinSection).queryByTestId("core-card-row-folder_mirror")).toBeNull();

    // 内置插件仍可切换启用状态
    fireEvent.click(within(builtinSection).getByTestId("plugin-toggle-builtin.todo"));
    expect(onToggle).toHaveBeenCalledWith("builtin.todo");
  });

  it("无扩展插件时显示引导空态，同时应用自带仍可展开", () => {
    render(
      <PluginInstalledList
        plugins={[makePlugin({ id: "builtin.mail", name: "邮箱聚合", source: "builtin" })]}
        enabledPlugins={["builtin.mail"]}
        onToggle={vi.fn()}
        onUninstall={vi.fn()}
      />,
    );

    expect(screen.getByTestId("plugin-group-external")).toHaveTextContent("还没有安装扩展插件");
    fireEvent.click(screen.getByTestId("plugin-group-builtin-toggle"));
    expect(screen.getByTestId("plugin-row-builtin.mail")).toBeVisible();
    expect(screen.getByTestId("core-card-row-notes")).toBeVisible();
  });
});
