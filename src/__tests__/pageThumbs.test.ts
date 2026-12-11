import { describe, expect, it } from "vitest";
import { pageThumbnails } from "../shared/pageThumbs";

const OPTS = { width: 96, height: 58, padding: 6 };

function rect(x: number, y: number, width: number, height: number) {
  return { x, y, width, height };
}

describe("页面缩略图几何", () => {
  it("所有页共用同一个缩放比例，拥挤的页面看起来更满", () => {
    const sparse = [rect(0, 0, 200, 100)];
    const crowded = [
      rect(0, 0, 200, 100),
      rect(220, 0, 200, 100),
      rect(440, 0, 200, 100),
      rect(0, 120, 200, 100),
    ];

    const [sparseThumb, crowdedThumb] = pageThumbnails([sparse, crowded], OPTS);

    const area = (thumb: typeof sparseThumb) =>
      thumb.rects.reduce((sum, item) => sum + item.width * item.height, 0);

    // 同一比例下，4 张卡的页面覆盖面积明显大于 1 张卡的页面
    expect(area(crowdedThumb)).toBeGreaterThan(area(sparseThumb) * 3);
    // 单卡页面的卡片宽度不应被"填满"整个缩略图（说明没有按页独立缩放）
    expect(sparseThumb.rects[0].width).toBeLessThan(OPTS.width);
  });

  it("矩形都落在内框里，不会越界", () => {
    const pages = [[rect(0, 0, 400, 300), rect(1200, 900, 400, 300)]];
    const [thumb] = pageThumbnails(pages, OPTS);

    for (const item of thumb.rects) {
      expect(item.x).toBeGreaterThanOrEqual(OPTS.padding - 0.001);
      expect(item.y).toBeGreaterThanOrEqual(OPTS.padding - 0.001);
      expect(item.x + item.width).toBeLessThanOrEqual(OPTS.width - OPTS.padding + 0.001);
      expect(item.y + item.height).toBeLessThanOrEqual(OPTS.height - OPTS.padding + 0.001);
    }
  });

  it("空页标记为 empty 且没有矩形", () => {
    const [empty] = pageThumbnails([[]], OPTS);
    expect(empty.empty).toBe(true);
    expect(empty.rects).toHaveLength(0);
  });

  it("完全没有卡片时也返回与页数等长的结果", () => {
    const thumbs = pageThumbnails([[], [], []], OPTS);
    expect(thumbs).toHaveLength(3);
    expect(thumbs.every((thumb) => thumb.empty)).toBe(true);
  });

  it("零尺寸或负尺寸不会产生负数矩形", () => {
    const [thumb] = pageThumbnails([[rect(10, 10, 0, -5)]], OPTS);
    expect(thumb.rects[0].width).toBeGreaterThan(0);
    expect(thumb.rects[0].height).toBeGreaterThan(0);
  });

  it("缩略图尺寸退化到 0 时不崩，返回空矩形", () => {
    const thumbs = pageThumbnails([[rect(0, 0, 100, 100)]], { width: 0, height: 0 });
    expect(thumbs[0].rects).toHaveLength(0);
    expect(thumbs[0].empty).toBe(false);
  });
});
