// 桌面分页缩略图几何：把每页的卡片矩形按**统一比例**缩到缩略图里。
//
// 为什么统一比例：各页单独缩放会让"只有一张卡"的页面看起来和"铺满 8 张卡"的页面
// 一样满，用户没法通过缩略图判断哪个页面更拥挤。所以先取所有页的并集作为公共坐标系，
// 再按同一个 scale 缩放。
//
// 纯函数，不碰 DOM、不渲染卡片内容 —— 缩略图只是布局示意。

export interface ThumbSourceRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ThumbRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PageThumb {
  /** 页序号（0 起） */
  page: number;
  /** 该页没有任何卡片 */
  empty: boolean;
  /** 缩略图坐标系里的卡片矩形 */
  rects: ThumbRect[];
}

export interface PageThumbOptions {
  /** 缩略图外框宽 */
  width: number;
  /** 缩略图外框高 */
  height: number;
  /** 内边距，留白避免卡片贴边 */
  padding?: number;
}

/** 卡片最小可视尺寸：太小就画不出形状，直接钳到 2px */
const MIN_RECT_PX = 2;

/**
 * 生成每页缩略图的矩形集合。
 *
 * `pages` 的长度即页数；越界/负数尺寸会被钳到合法区间，调用方不需要预处理。
 */
export function pageThumbnails(
  pages: readonly (readonly ThumbSourceRect[])[],
  options: PageThumbOptions,
): PageThumb[] {
  const width = Math.max(0, options.width);
  const height = Math.max(0, options.height);
  const padding = Math.max(0, options.padding ?? 6);
  const innerWidth = Math.max(0, width - padding * 2);
  const innerHeight = Math.max(0, height - padding * 2);

  const all = pages.flatMap((cards) => cards);
  if (all.length === 0 || innerWidth <= 0 || innerHeight <= 0) {
    return pages.map((cards, page) => ({ page, empty: cards.length === 0, rects: [] }));
  }

  const minX = Math.min(...all.map((card) => card.x));
  const minY = Math.min(...all.map((card) => card.y));
  const maxX = Math.max(...all.map((card) => card.x + Math.max(0, card.width)));
  const maxY = Math.max(...all.map((card) => card.y + Math.max(0, card.height)));
  const contentWidth = Math.max(1, maxX - minX);
  const contentHeight = Math.max(1, maxY - minY);

  // 等比缩放：取两个方向里更紧的那个，保证不裁切
  const scale = Math.min(innerWidth / contentWidth, innerHeight / contentHeight);
  const offsetX = padding + (innerWidth - contentWidth * scale) / 2;
  const offsetY = padding + (innerHeight - contentHeight * scale) / 2;

  return pages.map((cards, page) => ({
    page,
    empty: cards.length === 0,
    rects: cards.map((card) => {
      const left = offsetX + (card.x - minX) * scale;
      const top = offsetY + (card.y - minY) * scale;
      const w = Math.max(MIN_RECT_PX, Math.max(0, card.width) * scale);
      const h = Math.max(MIN_RECT_PX, Math.max(0, card.height) * scale);
      // 贴边保护：缩放后不许越出内框
      return {
        x: clamp(left, padding, Math.max(padding, width - padding - w)),
        y: clamp(top, padding, Math.max(padding, height - padding - h)),
        width: Math.min(w, innerWidth),
        height: Math.min(h, innerHeight),
      };
    }),
  }));
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}
