// 桌面异形卡片几何命中计算、沙箱相对图形边界裁剪与 DOM 命中收集工具
import type { HitRect, HitShape } from "./ipc";

/** 卡片内部相对坐标下的结构化命中图形（范围约束在 [0, cardW] × [0, cardH]） */
export type RelativeHitShape =
  | { kind: "rect"; x: number; y: number; width: number; height: number }
  | {
      kind: "roundedRect";
      x: number;
      y: number;
      width: number;
      height: number;
      radius: number;
    }
  | { kind: "ellipse"; cx: number; cy: number; rx: number; ry: number }
  | { kind: "polygon"; points: Array<[number, number]> };

/** 单张卡片最多允许上报的自定义子图形数 */
export const MAX_RELATIVE_HIT_SHAPES = 16;
/** 单个多边形最多允许保留的顶点数 */
export const MAX_RELATIVE_POLYGON_VERTICES = 32;
/** 异形卡片未就绪或空上报时的兜底可点击安全抓手尺寸（逻辑 px） */
export const SHAPED_SAFETY_ANCHOR_PX = 32;

function clampNumber(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.min(max, Math.max(min, value));
}

function downsamplePolygon(
  points: Array<[number, number]>,
  limit: number,
): Array<[number, number]> {
  if (points.length <= limit) return points;
  const total = points.length;
  return Array.from({ length: limit }, (_, idx) => {
    const picked = points[Math.floor((idx * total) / limit)];
    return [picked[0], picked[1]] as [number, number];
  });
}

/**
 * 清洗并严格裁剪三方插件经 Bridge 上报的相对几何命中图形，
 * 阻止超出卡片本身宽高范围、NaN/Infinity 或超上限多边形覆盖全屏点击。
 */
export function sanitizeRelativeHitShapes(
  raw: unknown,
  maxWidth: number,
  maxHeight: number,
): RelativeHitShape[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const boundW = Math.max(1, Number.isFinite(maxWidth) ? maxWidth : 1);
  const boundH = Math.max(1, Number.isFinite(maxHeight) ? maxHeight : 1);
  const result: RelativeHitShape[] = [];

  for (const item of raw) {
    if (result.length >= MAX_RELATIVE_HIT_SHAPES) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const kind = obj.kind;

    if (kind === "rect" || kind === "roundedRect") {
      const x0 = clampNumber(obj.x, 0, boundW);
      const y0 = clampNumber(obj.y, 0, boundH);
      const rawW = clampNumber(obj.width, 0, boundW);
      const rawH = clampNumber(obj.height, 0, boundH);
      if (x0 === null || y0 === null || rawW === null || rawH === null) continue;
      const w = Math.min(rawW, boundW - x0);
      const h = Math.min(rawH, boundH - y0);
      if (w <= 0 || h <= 0) continue;

      if (kind === "roundedRect") {
        const radius =
          clampNumber(obj.radius, 0, Math.min(w, h) / 2) ?? 0;
        result.push({ kind: "roundedRect", x: x0, y: y0, width: w, height: h, radius });
      } else {
        result.push({ kind: "rect", x: x0, y: y0, width: w, height: h });
      }
      continue;
    }

    if (kind === "ellipse") {
      const cx = clampNumber(obj.cx, 0, boundW);
      const cy = clampNumber(obj.cy, 0, boundH);
      const rawRx = clampNumber(obj.rx, 0, boundW / 2);
      const rawRy = clampNumber(obj.ry, 0, boundH / 2);
      if (cx === null || cy === null || rawRx === null || rawRy === null) continue;
      const rx = Math.min(rawRx, cx, boundW - cx);
      const ry = Math.min(rawRy, cy, boundH - cy);
      if (rx <= 0 || ry <= 0) continue;
      result.push({ kind: "ellipse", cx, cy, rx, ry });
      continue;
    }

    if (kind === "polygon" && Array.isArray(obj.points)) {
      const pts: Array<[number, number]> = [];
      for (const pt of obj.points) {
        if (!Array.isArray(pt) || pt.length < 2) continue;
        const px = clampNumber(pt[0], 0, boundW);
        const py = clampNumber(pt[1], 0, boundH);
        if (px === null || py === null) continue;
        pts.push([px, py]);
      }
      if (pts.length < 3) continue;
      result.push({
        kind: "polygon",
        points: downsamplePolygon(pts, MAX_RELATIVE_POLYGON_VERTICES),
      });
    }
  }

  return result;
}

/** 轻量比对两组相对命中图形是否一致，用于节流与跳过无意义的跨线程上报 */
export function relativeShapesEqual(
  a: readonly RelativeHitShape[] | undefined,
  b: readonly RelativeHitShape[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 将单个相对几何命中图形转换为物理像素 HitShape 与包围矩形 */
function convertRelativeHitShape(
  rel: RelativeHitShape,
  boxLeft: number,
  boxTop: number,
  dpr: number,
  originX: number,
  originY: number,
  toPhysicalRect: (l: number, t: number, w: number, h: number) => HitRect,
): { shape: HitShape; rect: HitRect; nonRect: boolean } {
  if (rel.kind === "rect") {
    const r = toPhysicalRect(boxLeft + rel.x, boxTop + rel.y, rel.width, rel.height);
    return { shape: { kind: "rect", ...r }, rect: r, nonRect: false };
  }
  if (rel.kind === "roundedRect") {
    const r = toPhysicalRect(boxLeft + rel.x, boxTop + rel.y, rel.width, rel.height);
    return {
      shape: { kind: "roundedRect", ...r, radius: Math.round(rel.radius * dpr) },
      rect: r,
      nonRect: true,
    };
  }
  if (rel.kind === "ellipse") {
    return {
      shape: {
        kind: "ellipse",
        cx: (boxLeft + rel.cx) * dpr + originX,
        cy: (boxTop + rel.cy) * dpr + originY,
        rx: rel.rx * dpr,
        ry: rel.ry * dpr,
      },
      rect: toPhysicalRect(
        boxLeft + rel.cx - rel.rx,
        boxTop + rel.cy - rel.ry,
        rel.rx * 2,
        rel.ry * 2,
      ),
      nonRect: true,
    };
  }
  const points: Array<[number, number]> = rel.points.map(([px, py]) => [
    (boxLeft + px) * dpr + originX,
    (boxTop + py) * dpr + originY,
  ]);
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return {
    shape: { kind: "polygon", points },
    rect: {
      x: Math.round(minX),
      y: Math.round(minY),
      width: Math.max(1, Math.round(maxX - minX)),
      height: Math.max(1, Math.round(maxY - minY)),
    },
    nonRect: true,
  };
}

/**
 * 扫描桌面 DOM 中的 `[data-hit-region]` 节点，转换为物理像素 `HitRect[]` 与结构化 `HitShape[]`。
 * 当存在椭圆、圆角矩形或自定义多边形时 `hasNonRectShape = true`；
 * 当有卡片单独上报 `interactiveShapesByCard` 时，额外输出 `interactiveShapes` 供 CardPeek 精准触发/退出。
 */
export function collectDesktopHitRegions(
  root: HTMLElement,
  options: {
    dpr: number;
    originX: number;
    originY: number;
    viewportWidth: number;
    viewportHeight: number;
    customShapesByCard?: ReadonlyMap<string, readonly RelativeHitShape[]>;
    interactiveShapesByCard?: ReadonlyMap<string, readonly RelativeHitShape[]>;
  },
): {
  rects: HitRect[];
  shapes: HitShape[];
  interactiveShapes?: HitShape[];
  hasNonRectShape: boolean;
} {
  const {
    dpr,
    originX,
    originY,
    viewportWidth,
    viewportHeight,
    customShapesByCard,
    interactiveShapesByCard,
  } = options;
  const nodes = root.querySelectorAll<HTMLElement>("[data-hit-region]");
  const rects: HitRect[] = [];
  const shapes: HitShape[] = [];
  const interactiveList: HitShape[] = [];
  let hasCustomInteractive = false;
  let hasNonRectShape = false;

  const toPhysicalRect = (
    left: number,
    top: number,
    width: number,
    height: number,
  ): HitRect => ({
    x: Math.round(left * dpr + originX),
    y: Math.round(top * dpr + originY),
    width: Math.round(width * dpr),
    height: Math.round(height * dpr),
  });

  nodes.forEach((node) => {
    if (node.closest('[data-page-active="false"]')) {
      return;
    }

    const box = node.getBoundingClientRect();
    const left = Math.max(0, box.left);
    const top = Math.max(0, box.top);
    const right = Math.min(viewportWidth, box.right);
    const bottom = Math.min(viewportHeight, box.bottom);
    if (right <= left || bottom <= top) {
      return;
    }

    const regionKind = node.getAttribute("data-hit-region");
    const nodeShape = node.getAttribute("data-td-hit-shape");

    if (regionKind === "shaped-card") {
      const cardId = node.getAttribute("data-card-id") ?? "";
      const clipW = right - left;
      const clipH = bottom - top;

      if (nodeShape === "circle" || nodeShape === "ellipse") {
        const w = box.width > 0 ? box.width : clipW;
        const h = box.height > 0 ? box.height : clipH;
        const cx = (box.left + w / 2) * dpr + originX;
        const cy = (box.top + h / 2) * dpr + originY;
        const rx = (w / 2) * dpr;
        const ry = (h / 2) * dpr;
        if (rx > 0 && ry > 0) {
          const ellipseShape: HitShape = { kind: "ellipse", cx, cy, rx, ry };
          shapes.push(ellipseShape);
          interactiveList.push(ellipseShape);
          rects.push(toPhysicalRect(left, top, clipW, clipH));
          hasNonRectShape = true;
        }
        return;
      }

      if (nodeShape === "custom") {
        const customShapes = customShapesByCard?.get(cardId);
        const customInteractive = interactiveShapesByCard?.get(cardId);
        if (customShapes && customShapes.length > 0) {
          for (const rel of customShapes) {
            const converted = convertRelativeHitShape(
              rel,
              box.left,
              box.top,
              dpr,
              originX,
              originY,
              toPhysicalRect,
            );
            shapes.push(converted.shape);
            rects.push(converted.rect);
            if (converted.nonRect) {
              hasNonRectShape = true;
            }
          }
          if (customInteractive !== undefined) {
            hasCustomInteractive = true;
            for (const rel of customInteractive) {
              const converted = convertRelativeHitShape(
                rel,
                box.left,
                box.top,
                dpr,
                originX,
                originY,
                toPhysicalRect,
              );
              interactiveList.push(converted.shape);
            }
          } else {
            for (const rel of customShapes) {
              const converted = convertRelativeHitShape(
                rel,
                box.left,
                box.top,
                dpr,
                originX,
                originY,
                toPhysicalRect,
              );
              interactiveList.push(converted.shape);
            }
          }
          // 若自定义上报全由 sub-rects 组成，同样需要调用 HitShapes 以替换包围矩形
          if (!hasNonRectShape && customShapes.length > 0) {
            hasNonRectShape = true;
          }
          return;
        }
        // 兜底安全抓手：插件尚未上报自定义形状或上报为空时，保留左上角 32×32 防失联抓手
        const anchor = toPhysicalRect(
          left,
          top,
          Math.min(SHAPED_SAFETY_ANCHOR_PX, clipW),
          Math.min(SHAPED_SAFETY_ANCHOR_PX, clipH),
        );
        const anchorShape: HitShape = { kind: "rect", ...anchor };
        shapes.push(anchorShape);
        interactiveList.push(anchorShape);
        rects.push(anchor);
        hasNonRectShape = true;
        return;
      }

      const rect = toPhysicalRect(left, top, clipW, clipH);
      const rectShape: HitShape = { kind: "rect", ...rect };
      shapes.push(rectShape);
      interactiveList.push(rectShape);
      rects.push(rect);
      return;
    }

    // 声明式微件子节点自带圆/圆角标记时支持精确几何命中
    if (nodeShape === "circle" || nodeShape === "ellipse") {
      const w = box.width > 0 ? box.width : right - left;
      const h = box.height > 0 ? box.height : bottom - top;
      const ellipseShape: HitShape = {
        kind: "ellipse",
        cx: (box.left + w / 2) * dpr + originX,
        cy: (box.top + h / 2) * dpr + originY,
        rx: (w / 2) * dpr,
        ry: (h / 2) * dpr,
      };
      shapes.push(ellipseShape);
      interactiveList.push(ellipseShape);
      rects.push(toPhysicalRect(left, top, right - left, bottom - top));
      hasNonRectShape = true;
      return;
    }

    const rect = toPhysicalRect(left, top, right - left, bottom - top);
    const rectShape: HitShape = { kind: "rect", ...rect };
    shapes.push(rectShape);
    interactiveList.push(rectShape);
    rects.push(rect);
  });

  return hasCustomInteractive
    ? { rects, shapes, interactiveShapes: interactiveList, hasNonRectShape }
    : { rects, shapes, hasNonRectShape };
}
