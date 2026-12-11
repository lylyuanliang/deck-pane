import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { OrbPluginSkin } from "../components/orb/OrbPluginSkin";
import {
  BUILTIN_ORB_SKIN_ID,
  formatPadded,
  resolveOrbSkinId,
  resolvePageAttr,
  skinRootClass,
  type OrbSkinAssets,
  type OrbSkinData,
} from "../shared/orbSkin";
import { pageThumbnails } from "../shared/pageThumbs";

const pages = pageThumbnails(
  [
    [{ x: 0, y: 0, width: 200, height: 120 }],
    [{ x: 0, y: 0, width: 120, height: 120 }],
  ],
  { width: 100, height: 62 },
);

const data: OrbSkinData = {
  pages: [
    { index: 0, name: "开发工作区", cardCount: 3, thumb: pages[0] },
    { index: 1, name: "临时工作区", cardCount: 1, thumb: pages[1] },
  ],
  currentPage: 0,
  explicitPages: 2,
  allCardsHidden: false,
};

const skin: OrbSkinAssets = {
  id: "demo.orb",
  name: "演示皮肤",
  html: `
    <div class="demo">
      <button data-orb="drag" class="ball"></button>
      <div data-orb="panel">
        <div data-orb="actions">
          <button data-action="new-card"></button>
        </div>
        <div data-orb="pager">
          <button data-pager="next"></button>
          <button data-pager="add"></button>
        </div>
        <div data-orb="stage">
          <template data-orb-repeat="pages">
            <div data-orb="page-card">
              <span data-orb-value="page-index" data-format="padded"></span>
              <div data-orb-value="thumbnail"></div>
              <span data-orb-value="page-name"></span>
            </div>
          </template>
        </div>
        <div data-orb-value="dots"></div>
        <span data-orb-value="page-badge"></span>
      </div>
    </div>
  `,
  css: ".td-orb-skin-demo-orb .ball { width: 56px; height: 56px; }",
  tokens: {},
};

function renderSkin(overrides: Partial<Parameters<typeof OrbPluginSkin>[0]> = {}) {
  return render(
    <OrbPluginSkin
      skin={skin}
      xPct={0.8}
      yPct={0.8}
      data={data}
      onMove={() => {}}
      onMoveEnd={() => {}}
      onPageChange={() => {}}
      onAddPage={() => {}}
      onRemovePage={() => {}}
      onAction={() => {}}
      {...overrides}
    />,
  );
}

describe("悬浮球皮肤契约工具", () => {
  it("skinRootClass 把插件 id 转成安全的 CSS 前缀", () => {
    expect(skinRootClass("deckpane.orb-radial")).toBe("td-orb-skin-deckpane-orb-radial");
    expect(skinRootClass("Demo Orb")).toBe("td-orb-skin-demo-orb");
  });

  it("formatPadded 补零", () => {
    expect(formatPadded(1)).toBe("01");
    expect(formatPadded(12)).toBe("12");
  });

  it("resolvePageAttr 支持 current/next/数字并夹取范围", () => {
    expect(resolvePageAttr(null, 1, 3)).toBe(1);
    expect(resolvePageAttr("next", 0, 3)).toBe(1);
    expect(resolvePageAttr("next", 2, 3)).toBe(2);
    expect(resolvePageAttr("0", 2, 3)).toBe(0);
    expect(resolvePageAttr("9", 0, 3)).toBe(2);
  });

  it("resolveOrbSkinId 处理旧值与未安装插件", () => {
    expect(resolveOrbSkinId(undefined, [])).toBe(BUILTIN_ORB_SKIN_ID);
    expect(resolveOrbSkinId("stack", [])).toBe(BUILTIN_ORB_SKIN_ID);
    // radial-stack 映射到市场插件 id，未安装则回退内置
    expect(resolveOrbSkinId("radial-stack", [])).toBe(BUILTIN_ORB_SKIN_ID);
    expect(resolveOrbSkinId("radial-stack", ["deckpane.orb-radial"])).toBe("deckpane.orb-radial");
    expect(resolveOrbSkinId("demo.orb", ["demo.orb"])).toBe("demo.orb");
  });
});

describe("插件悬浮球渲染", () => {
  it("展开后按 repeat 模板为每页渲染一张卡，并写入页名与缩略图", async () => {
    renderSkin();
    fireEvent.mouseEnter(screen.getByTestId("orb-plugin-skin"));

    const root = screen.getByTestId("orb-plugin-skin-root");
    await waitFor(() => expect(root.querySelectorAll('[data-orb="page-card"]')).toHaveLength(2));
    expect(root.textContent).toContain("开发工作区");
    expect(root.textContent).toContain("临时工作区");
    expect(root.textContent).toContain("01");
    expect(root.querySelectorAll('[data-orb-value="thumbnail"] svg')).toHaveLength(2);
  });

  it("点击页卡切换页面，点击动作与翻页按钮回调宿主", async () => {
    const onPageChange = vi.fn();
    const onAddPage = vi.fn();
    const onAction = vi.fn();
    renderSkin({ onPageChange, onAddPage, onAction });
    fireEvent.mouseEnter(screen.getByTestId("orb-plugin-skin"));
    const root = screen.getByTestId("orb-plugin-skin-root");

    await waitFor(() => expect(root.querySelectorAll('[data-orb="page-card"]')).toHaveLength(2));
    fireEvent.click(root.querySelectorAll('[data-orb="page-card"]')[1]);
    expect(onPageChange).toHaveBeenCalledWith(1);

    fireEvent.click(root.querySelector('[data-action="new-card"]')!);
    expect(onAction).toHaveBeenCalledWith("new-card");

    fireEvent.click(root.querySelector('[data-pager="add"]')!);
    expect(onAddPage).toHaveBeenCalled();
  });

  it("值节点写入当前页/总页数，dots 渲染可点击页码", async () => {
    const onPageChange = vi.fn();
    renderSkin({ onPageChange });
    fireEvent.mouseEnter(screen.getByTestId("orb-plugin-skin"));

    const root = screen.getByTestId("orb-plugin-skin-root");
    await waitFor(() => expect(root.textContent).toContain("1/2"));
    const dots = root.querySelectorAll("[data-orb-dot]");
    expect(dots).toHaveLength(2);
    fireEvent.click(dots[1]);
    expect(onPageChange).toHaveBeenCalledWith(1);
  });

  it("沙箱节点带 hit-region，装饰节点不带", async () => {
    renderSkin();
    fireEvent.mouseEnter(screen.getByTestId("orb-plugin-skin"));
    const root = screen.getByTestId("orb-plugin-skin-root");

    expect(root.querySelector('[data-orb="drag"]')!.getAttribute("data-hit-region")).toBe("orb");
    expect(root.querySelector('[data-orb="panel"]')!.getAttribute("data-hit-region")).toBe("modal");
    expect(root.querySelector('.demo')!.getAttribute("data-hit-region")).toBeNull();
  });

  it("没有模板时渲染空根节点，不抛错", () => {
    renderSkin({ skin: { ...skin, html: "" } });
    const root = screen.getByTestId("orb-plugin-skin-root");
    expect(root.innerHTML).toBe("");
  });
});

