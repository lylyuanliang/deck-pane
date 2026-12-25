// 弹性卡片式布局多分辨率 × DPI 缩放矩阵测试
import { describe, expect, it } from "vitest";
import {
  classifyCardElasticPolicy,
  computeElasticSpacing,
  formatViewportProfileKey,
  resolveElasticViewportLayout,
  type ViewportMetrics,
} from "../shared/elasticCardLayout";
import type { CardInstance } from "../shared/types";

function makeCard(
  id: string,
  page: number,
  x: number,
  y: number,
  width: number,
  height: number,
  vp: ViewportMetrics,
  pluginTypeId?: string,
): CardInstance {
  return {
    id,
    kind: pluginTypeId ? "plugin" : "container",
    pluginTypeId,
    title: id,
    items: [],
    hidden: false,
    pinnedInDrawer: false,
    drawerOrder: 0,
    desktopLayout: {
      page,
      xPct: Number((x / vp.width).toFixed(6)),
      yPct: Number((y / vp.height).toFixed(6)),
      canvasY: y,
      width,
      height,
    },
  };
}

function assertNoOverlapAndInBounds(cards: CardInstance[], vp: ViewportMetrics) {
  const spacing = computeElasticSpacing(vp.width);
  const byPage = new Map<number, CardInstance[]>();
  for (const card of cards) {
    if (card.hidden) continue;
    const p = card.desktopLayout.page ?? 0;
    byPage.set(p, [...(byPage.get(p) ?? []), card]);
  }
  for (const list of byPage.values()) {
    for (const c of list) {
      const x = Math.round(c.desktopLayout.xPct * vp.width);
      expect(x).toBeGreaterThanOrEqual(spacing.marginX - 1);
      expect(x + c.desktopLayout.width).toBeLessThanOrEqual(vp.width - spacing.marginX + 1);
      expect(c.desktopLayout.width).toBeGreaterThan(0);
      expect(c.desktopLayout.height).toBeGreaterThan(0);
    }
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i].desktopLayout;
        const b = list[j].desktopLayout;
        const ax = Math.round(a.xPct * vp.width);
        const ay = a.canvasY ?? Math.round(a.yPct * vp.height);
        const bx = Math.round(b.xPct * vp.width);
        const by = b.canvasY ?? Math.round(b.yPct * vp.height);
        const overlaps =
          ax < bx + b.width + spacing.gap - 1 &&
          ax + a.width + spacing.gap - 1 > bx &&
          ay < by + b.height + spacing.gap - 1 &&
          ay + a.height + spacing.gap - 1 > by;
        expect(overlaps).toBe(false);
      }
    }
  }
}

describe("elasticCardLayout", () => {
  it("构造包含 DPI 缩放比例的独立档案键并压缩窄屏间距", () => {
    expect(formatViewportProfileKey({ width: 1920, height: 1080, scaleFactor: 1.25 })).toBe(
      "1920x1080@125",
    );
    expect(computeElasticSpacing(2560).gap).toBe(16);
    expect(computeElasticSpacing(1280).gap).toBeLessThan(16);
    expect(computeElasticSpacing(900).gap).toBeLessThan(computeElasticSpacing(1280).gap);
    expect(computeElasticSpacing(640).gap).toBe(8);
  });

  it("固定内容型小卡在大屏上限制放大上限，避免比例失真", () => {
    const src: ViewportMetrics = { width: 1280, height: 720, scaleFactor: 1 };
    const dst: ViewportMetrics = { width: 3840, height: 2160, scaleFactor: 1.5 };
    const clock = makeCard("clock", 0, 24, 24, 240, 180, src, "monitor-pomodoro");
    const notes = makeCard("notes", 0, 280, 24, 320, 240, src, "notes");
    expect(classifyCardElasticPolicy(clock)).toBe("fixed-compact");
    expect(classifyCardElasticPolicy(notes)).toBe("elastic");

    const next = resolveElasticViewportLayout([clock, notes], src, dst);
    expect(next).not.toBeNull();
    const scaledClock = next!.find((c) => c.id === "clock")!;
    const scaledNotes = next!.find((c) => c.id === "notes")!;
    expect(scaledClock.desktopLayout.width / 240).toBeLessThanOrEqual(1.16);
    expect(scaledNotes.desktopLayout.width / 320).toBeGreaterThan(scaledClock.desktopLayout.width / 240);
    assertNoOverlapAndInBounds(next!, dst);
  });

  it("在常见多分辨率 × DPI 矩阵切换时零重叠、不越界且切回原环境精确复原", () => {
    const origin: ViewportMetrics = { width: 1920, height: 1080, scaleFactor: 1 };
    const initial: CardInstance[] = [
      makeCard("organizer", 0, 24, 24, 420, 620, origin, "desktop-organizer"),
      makeCard("todo", 0, 468, 24, 320, 260, origin, "todo"),
      makeCard("notes", 0, 804, 24, 340, 260, origin, "notes"),
      makeCard("clip", 0, 468, 300, 320, 240, origin, "clipboard"),
      makeCard("monitor", 0, 804, 300, 240, 180, origin, "monitor-pomodoro"),
      makeCard("mail", 1, 468, 24, 380, 300, origin, "mail"),
    ];

    const matrix: ViewportMetrics[] = [
      { width: 2560, height: 1440, scaleFactor: 1.25 },
      { width: 2560, height: 1600, scaleFactor: 1.5 },
      { width: 1920, height: 1080, scaleFactor: 1.25 },
      { width: 1536, height: 864, scaleFactor: 1.25 },
      { width: 1280, height: 720, scaleFactor: 1 },
      { width: 800, height: 600, scaleFactor: 1 },
      { width: 640, height: 480, scaleFactor: 1 },
    ];

    for (const target of matrix) {
      const adapted = resolveElasticViewportLayout(initial, origin, target);
      expect(adapted).not.toBeNull();
      assertNoOverlapAndInBounds(adapted!, target);

      // 切回原始分辨率与 DPI 后必须 100% 精确复原
      const restored = resolveElasticViewportLayout(adapted!, target, origin);
      expect(restored).not.toBeNull();
      expect(restored!.map((c) => c.desktopLayout)).toEqual(
        initial.map((c) => c.desktopLayout),
      );
    }
  });
});
