import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { FloatingStack } from "../components/FloatingStack";
import { pageThumbnails } from "../shared/pageThumbs";

const baseProps = {
  xPct: 0.8,
  yPct: 0.8,
  currentPage: 0,
  pageCount: 2,
  explicitPages: 2,
  pageCardCounts: [3, 1],
  canRemoveCurrentPage: false,
  onMove: () => {},
  onMoveEnd: () => {},
  onPageChange: () => {},
  onAddPage: () => {},
  onRemovePage: () => {},
  onNewCard: () => {},
  onCycleTheme: () => {},
  onAlignDesktop: () => {},
  onToggleHideAllCards: () => {},
  onOpenSettings: () => {},
};

function openPanel() {
  fireEvent.mouseEnter(screen.getByTestId("floating-orb"));
  return screen.getByTestId("floating-stack-panel");
}

describe("FloatingStack 页面缩略图", () => {
  it("有真实布局时画等比矩形，矩形数量与卡片数一致", () => {
    const thumbs = pageThumbnails(
      [
        [
          { x: 0, y: 0, width: 40, height: 30 },
          { x: 50, y: 0, width: 40, height: 30 },
          { x: 0, y: 40, width: 40, height: 20 },
        ],
        [{ x: 0, y: 0, width: 100, height: 60 }],
      ],
      { width: 100, height: 62, padding: 4 },
    );

    render(<FloatingStack {...baseProps} pageThumbs={thumbs} />);
    const panel = openPanel();

    const live = panel.querySelector(".fs-preview--live");
    expect(live).not.toBeNull();
    expect(live!.querySelectorAll("rect")).toHaveLength(3);
    // 密度占位方块不应同时出现
    expect(panel.querySelector(".fs-preview__block")).toBeNull();
  });

  it("没有缩略图数据时退回密度示意", () => {
    render(<FloatingStack {...baseProps} />);
    const panel = openPanel();

    expect(panel.querySelector(".fs-preview--live")).toBeNull();
    expect(panel.querySelectorAll(".fs-preview__block").length).toBeGreaterThan(0);
  });

  it("空页即使给了缩略图数据也不画空框，仍是密度占位", () => {
    const thumbs = pageThumbnails([[], []], { width: 100, height: 62, padding: 4 });
    render(
      <FloatingStack {...baseProps} pageCardCounts={[0, 0]} pageThumbs={thumbs} />,
    );
    const panel = openPanel();

    expect(panel.querySelector(".fs-preview--live")).toBeNull();
  });
});
