// 弹性卡片式布局引擎（原创独立实现）
// 核心策略：
// 1. 以「逻辑宽高 + DPI 缩放比」为档案键，切换分辨率或外接屏后切回可精确还原原布局；
// 2. 空间收窄时优先压缩卡片间距与外边距，再按卡片语义策略缩放宽高；
// 3. 固定内容型卡片限制放大上限，弹性内容型卡片在安全上下界内伸缩；
// 4. 同页零重叠、横向绝不越界，极端小屏自动纵向顺延兜底。
import {
  GAP,
  MARGIN_MIN,
  MIN_STANDARD_CARD_HEIGHT,
  MIN_STANDARD_CARD_WIDTH,
} from "./layoutTokens";
import type { CardInstance, DesktopRect } from "./types";
import { migrateLegacyRect } from "./viewportMigration";

export interface ViewportMetrics {
  width: number;
  height: number;
  /** 可选显示缩放系数（如 window.devicePixelRatio），缺省按 1.0 处理 */
  scaleFactor?: number;
}

export interface ElasticSpacing {
  gap: number;
  marginX: number;
  marginY: number;
}

export type CardElasticPolicy = "organizer" | "fixed-compact" | "elastic";

const DEFAULT_SCALE_FACTOR = 1;
const MIN_ELASTIC_WIDTH = Math.min(160, MIN_STANDARD_CARD_WIDTH);
const MIN_ELASTIC_HEIGHT = Math.min(120, MIN_STANDARD_CARD_HEIGHT);
const MAX_FIXED_GROWTH_RATIO = 1.15;
const MAX_ELASTIC_GROWTH_RATIO = 1.35;
const MIN_FIXED_SHRINK_RATIO = 0.85;
const MIN_ELASTIC_SHRINK_RATIO = 0.68;

/** 归一化缩放因子，确保非法值安全回退至 1.0 */
export function normalizeScaleFactor(scaleFactor?: number): number {
  if (typeof scaleFactor !== "number" || !Number.isFinite(scaleFactor) || scaleFactor <= 0) {
    return DEFAULT_SCALE_FACTOR;
  }
  return Math.max(0.5, Math.min(4, Math.round(scaleFactor * 100) / 100));
}

/** 构造含 DPI 缩放信息的视口档案键（如 1920x1080@125） */
export function formatViewportProfileKey(vp: ViewportMetrics): string {
  const w = Math.round(vp.width);
  const h = Math.round(vp.height);
  const scalePct = Math.round(normalizeScaleFactor(vp.scaleFactor) * 100);
  return `${w}x${h}@${scalePct}`;
}

/** 兼容旧版仅按 WxH 存储的视口档案键 */
export function formatLegacyViewportKey(vp: Pick<ViewportMetrics, "width" | "height">): string {
  return `${Math.round(vp.width)}x${Math.round(vp.height)}`;
}

/** 根据目标逻辑视口宽度计算自适应间距与安全边距（基于 layoutTokens 的 GAP/MARGIN_MIN 派生，空间变窄时优先压缩留白） */
export function computeElasticSpacing(viewportWidth: number): ElasticSpacing {
  const w = Number.isFinite(viewportWidth) ? viewportWidth : 1280;
  if (w >= 1600) {
    return { gap: GAP, marginX: MARGIN_MIN, marginY: MARGIN_MIN };
  }
  if (w >= 1100) {
    return {
      gap: Math.max(8, GAP - 2),
      marginX: Math.max(12, MARGIN_MIN - 4),
      marginY: Math.max(12, MARGIN_MIN - 4),
    };
  }
  if (w >= 800) {
    return {
      gap: Math.max(8, Math.round(GAP * 0.625)),
      marginX: Math.max(10, Math.round(MARGIN_MIN * 0.58)),
      marginY: Math.max(12, Math.round(MARGIN_MIN * 0.67)),
    };
  }
  return {
    gap: Math.max(8, Math.round(GAP * 0.5)),
    marginX: Math.max(8, Math.round(MARGIN_MIN * 0.42)),
    marginY: Math.max(10, Math.round(MARGIN_MIN * 0.5)),
  };
}

/** 判定卡片的弹性缩放语义策略 */
export function classifyCardElasticPolicy(card: CardInstance): CardElasticPolicy {
  if (card.pluginTypeId === "desktop-organizer") {
    return "organizer";
  }
  const fixedTypes = new Set([
    "monitor-pomodoro",
    "pomodoro",
    "system-monitor",
    "weather",
    "clock",
    "calendar-mini",
  ]);
  if (card.pluginTypeId && fixedTypes.has(card.pluginTypeId)) {
    return "fixed-compact";
  }
  if (card.desktopLayout.width <= 240 && card.desktopLayout.height <= 208) {
    return "fixed-compact";
  }
  return "elastic";
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function roundEven(value: number): number {
  return Math.max(1, Math.round(value / 2) * 2);
}

/** 按语义策略与源→目标空间比例计算弹性卡片目标尺寸（始终不超过可用宽度） */
export function computeElasticCardSize(
  baseWidth: number,
  baseHeight: number,
  policy: CardElasticPolicy,
  scaleRatio: number,
  maxUsableWidth: number,
): { width: number; height: number } {
  const safeBaseW = Math.max(1, Number.isFinite(baseWidth) ? baseWidth : 304);
  const safeBaseH = Math.max(1, Number.isFinite(baseHeight) ? baseHeight : 240);
  const safeMaxW = Math.max(1, Math.floor(maxUsableWidth));

  if (policy === "organizer") {
    const ratio = clamp(scaleRatio, 0.72, 1.15);
    const width = Math.min(safeMaxW, Math.max(Math.min(220, safeMaxW), roundEven(safeBaseW * ratio)));
    const height = Math.max(Math.min(MIN_ELASTIC_HEIGHT, safeBaseH), roundEven(safeBaseH * ratio));
    return { width, height };
  }

  if (policy === "fixed-compact") {
    const ratio = clamp(scaleRatio, MIN_FIXED_SHRINK_RATIO, MAX_FIXED_GROWTH_RATIO);
    const minW = Math.min(safeBaseW, MIN_ELASTIC_WIDTH, safeMaxW);
    const minH = Math.min(safeBaseH, MIN_ELASTIC_HEIGHT);
    const width = Math.min(safeMaxW, Math.max(minW, roundEven(safeBaseW * ratio)));
    const height = Math.max(minH, roundEven(safeBaseH * ratio));
    return { width, height };
  }

  const ratio = clamp(scaleRatio, MIN_ELASTIC_SHRINK_RATIO, MAX_ELASTIC_GROWTH_RATIO);
  const minW = Math.min(safeBaseW, MIN_ELASTIC_WIDTH, safeMaxW);
  const minH = Math.min(safeBaseH, MIN_ELASTIC_HEIGHT);
  const width = Math.min(safeMaxW, Math.max(minW, roundEven(safeBaseW * ratio)));
  const height = Math.max(minH, roundEven(safeBaseH * ratio));
  return { width, height };
}

interface PlacedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function rectsOverlapWithGap(a: PlacedRect, b: PlacedRect, gap: number): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  );
}

/** 在指定区间内按「行扫描优先」查找不重叠落点，放不下时自动延展至当前页底部下方 */
function findFlowPlacement(
  minX: number,
  maxX: number,
  startY: number,
  preferredX: number,
  preferredY: number,
  size: { width: number; height: number },
  occupied: readonly PlacedRect[],
  gap: number,
): PlacedRect {
  const clampedMinX = Math.floor(minX);
  const clampedMaxX = Math.max(clampedMinX, Math.floor(maxX));
  const clampedPrefX = clamp(Math.round(preferredX), clampedMinX, clampedMaxX);
  const clampedPrefY = Math.max(Math.round(startY), Math.round(preferredY));

  const preferred: PlacedRect = {
    x: clampedPrefX,
    y: clampedPrefY,
    width: size.width,
    height: size.height,
  };
  if (!occupied.some((other) => rectsOverlapWithGap(preferred, other, gap))) {
    return preferred;
  }

  // 候选 Y 从顶部 startY 以及所有已占用矩形底边 + gap 收集，按升序查找最紧凑无重叠槽位
  const candidateYs = new Set<number>([Math.round(startY)]);
  for (const rect of occupied) {
    candidateYs.add(rect.y);
    candidateYs.add(rect.y + rect.height + gap);
  }
  const sortedYs = [...candidateYs].filter((y) => y >= startY).sort((a, b) => a - b);

  // 候选 X 从左起点、优先位置以及各占用矩形右缘 + gap 收集，优先贴合左侧或原水平比例
  const candidateXs = new Set<number>([clampedMinX, clampedPrefX]);
  for (const rect of occupied) {
    const rightX = rect.x + rect.width + gap;
    if (rightX <= clampedMaxX) {
      candidateXs.add(rightX);
    }
  }
  const sortedXs = [...candidateXs].filter((x) => x >= clampedMinX && x <= clampedMaxX).sort((a, b) => a - b);

  for (const y of sortedYs) {
    for (const x of sortedXs) {
      const candidate: PlacedRect = { x, y, width: size.width, height: size.height };
      if (!occupied.some((other) => rectsOverlapWithGap(candidate, other, gap))) {
        return candidate;
      }
    }
  }

  const maxBottom = occupied.reduce((max, r) => Math.max(max, r.y + r.height + gap), startY);
  return {
    x: clampedMinX,
    y: maxBottom,
    width: size.width,
    height: size.height,
  };
}

function buildDesktopRect(
  base: DesktopRect,
  page: number,
  placed: PlacedRect,
  target: ViewportMetrics,
): DesktopRect {
  return {
    ...base,
    page,
    xPct: Number((placed.x / target.width).toFixed(6)),
    yPct: Number((placed.y / target.height).toFixed(6)),
    canvasY: placed.y,
    width: placed.width,
    height: placed.height,
  };
}

/**
 * 弹性卡片式布局视口切换入口：
 * - 切离 source 时完整存档其原始几何尺寸（含 DPI 档案键）；
 * - 切回已存档目标环境时优先精确还原；
 * - 未存档环境采用「压缩间距 → 语义弹性缩放 → 紧凑流式无重叠重排」三段策略适配。
 */
export function resolveElasticViewportLayout(
  cards: CardInstance[],
  source: ViewportMetrics,
  target: ViewportMetrics,
  sourcePaneOverride?: number,
  reflowPage?: number,
): CardInstance[] | null {
  if (
    [source.width, source.height, target.width, target.height].some(
      (n) => !Number.isFinite(n) || n <= 0,
    )
  ) {
    return null;
  }

  const sourceKey = formatViewportProfileKey(source);
  const targetKey = formatViewportProfileKey(target);
  const legacyTargetKey = formatLegacyViewportKey(target);

  const sourceOrganizer = cards.find(
    (card) => !card.hidden && card.pluginTypeId === "desktop-organizer",
  );
  const sourcePane = sourceOrganizer
    ? sourcePaneOverride && sourcePaneOverride > 0 && sourcePaneOverride < source.width
      ? sourcePaneOverride
      : sourceOrganizer.desktopLayout.xPct * source.width + sourceOrganizer.desktopLayout.width
    : 0;

  const converted = cards.map((card) =>
    card.pluginTypeId === "desktop-organizer"
      ? { ...card.desktopLayout, page: card.desktopLayout.page ?? 0 }
      : migrateLegacyRect(card.desktopLayout, source, sourcePane),
  );
  if (converted.some((rect) => rect === null)) {
    return null;
  }

  const next: Array<CardInstance & { desktopLayoutsByViewport: Record<string, DesktopRect> }> =
    cards.map((card, index) => ({
      ...card,
      desktopLayout: { ...converted[index]! },
      desktopLayoutsByViewport: {
        ...card.desktopLayoutsByViewport,
        [sourceKey]: { ...converted[index]! },
      },
    }));

  const targetSpacing = computeElasticSpacing(target.width);
  const sourceSpacing = computeElasticSpacing(source.width);
  const targetUsableW = Math.max(1, target.width - targetSpacing.marginX * 2);
  const sourceUsableW = Math.max(1, source.width - sourceSpacing.marginX * 2);
  const rawScaleRatio = targetUsableW / sourceUsableW;

  const pageOccupied = new Map<number, PlacedRect[]>();
  const restoreSavedRect = (
    card: CardInstance & { desktopLayoutsByViewport: Record<string, DesktopRect> },
  ): DesktopRect | undefined => {
    if (reflowPage !== undefined && (card.desktopLayout.page ?? 0) === reflowPage) {
      return undefined;
    }
    return card.desktopLayoutsByViewport[targetKey] ?? card.desktopLayoutsByViewport[legacyTargetKey];
  };

  // 先处理左侧整理卡：宽屏保留独立左栏，窄屏自动参与弹性流式排布
  const organizer = next.find(
    (card) => !card.hidden && card.pluginTypeId === "desktop-organizer",
  );
  let reservedLeft = targetSpacing.marginX;
  let fixedOrganizer = false;
  if (organizer) {
    const orgSaved = restoreSavedRect(organizer);
    const orgBase = orgSaved ?? organizer.desktopLayout;
    const orgSize = orgSaved
      ? { width: Math.min(targetUsableW, orgSaved.width), height: orgSaved.height }
      : computeElasticCardSize(
          orgBase.width,
          orgBase.height,
          "organizer",
          rawScaleRatio,
          targetUsableW,
        );
    const minRightCardSpace = MIN_ELASTIC_WIDTH + targetSpacing.gap;
    const hasOtherVisibleOnPage0 = next.some(
      (c) => !c.hidden && c !== organizer && (c.desktopLayout.page ?? 0) === 0,
    );
    const canKeepLeftRail =
      !hasOtherVisibleOnPage0 || targetUsableW >= orgSize.width + minRightCardSpace;

    if (canKeepLeftRail) {
      fixedOrganizer = true;
      const placedOrg: PlacedRect = orgSaved
        ? {
            x: clamp(
              Math.round(orgSaved.xPct * target.width),
              targetSpacing.marginX,
              Math.max(targetSpacing.marginX, target.width - targetSpacing.marginX - orgSize.width),
            ),
            y: orgSaved.canvasY ?? Math.round(orgSaved.yPct * target.height),
            width: orgSize.width,
            height: orgSize.height,
          }
        : {
            x: targetSpacing.marginX,
            y: targetSpacing.marginY,
            width: orgSize.width,
            height: orgSize.height,
          };
      const layout = buildDesktopRect(orgBase, 0, placedOrg, target);
      organizer.desktopLayout = layout;
      organizer.desktopLayoutsByViewport[targetKey] = { ...layout };
      reservedLeft = placedOrg.x + placedOrg.width + targetSpacing.gap;
      pageOccupied.set(0, [placedOrg]);
    }
  }

  // 首先还原已命中目标档案的卡片（非显式重排页）
  const handled = new Set<CardInstance>();
  if (fixedOrganizer && organizer) {
    handled.add(organizer);
  }
  for (const card of next) {
    if (handled.has(card)) continue;
    const saved = restoreSavedRect(card);
    if (!saved) continue;
    const page = saved.page ?? 0;
    const minX = fixedOrganizer ? reservedLeft : targetSpacing.marginX;
    const maxRight = target.width - targetSpacing.marginX;
    const safeW = Math.min(Math.max(1, maxRight - minX), saved.width);
    const placed: PlacedRect = {
      x: clamp(Math.round(saved.xPct * target.width), minX, Math.max(minX, maxRight - safeW)),
      y: saved.canvasY ?? Math.round(saved.yPct * target.height),
      width: safeW,
      height: saved.height,
    };
    const layout = buildDesktopRect(saved, page, placed, target);
    card.desktopLayout = layout;
    card.desktopLayoutsByViewport[targetKey] = { ...layout };
    handled.add(card);
    if (!card.hidden) {
      pageOccupied.set(page, [...(pageOccupied.get(page) ?? []), placed]);
    }
  }

  // 对未命中目标档案的卡片按阅读顺序（页码 → Y → X）执行弹性缩放与无重叠流式落位
  const remaining = next
    .filter((card) => !handled.has(card))
    .sort(
      (a, b) =>
        (a.desktopLayout.page ?? 0) - (b.desktopLayout.page ?? 0) ||
        (a.desktopLayout.canvasY ?? a.desktopLayout.yPct * source.height) -
          (b.desktopLayout.canvasY ?? b.desktopLayout.yPct * source.height) ||
        a.desktopLayout.xPct - b.desktopLayout.xPct,
    );

  for (const card of remaining) {
    const original = card.desktopLayout;
    const page = original.page ?? 0;
    const minX = fixedOrganizer ? reservedLeft : targetSpacing.marginX;
    const maxRight = target.width - targetSpacing.marginX;
    const maxCardWidth = Math.max(1, maxRight - minX);
    const policy = classifyCardElasticPolicy(card);
    const sourcePaneUsable =
      fixedOrganizer && source.width > sourcePane ? source.width - sourcePane : sourceUsableW;
    const paneScaleRatio = maxCardWidth / Math.max(1, sourcePaneUsable);

    const size = computeElasticCardSize(
      original.width,
      original.height,
      policy,
      paneScaleRatio,
      maxCardWidth,
    );

    const sourceX = original.xPct * source.width;
    const relativeX =
      fixedOrganizer && source.width > sourcePane
        ? (sourceX - sourcePane) / Math.max(1, source.width - sourcePane)
        : (sourceX - sourceSpacing.marginX) / sourceUsableW;
    const preferredX = minX + clamp(relativeX, 0, 1) * maxCardWidth;
    const preferredY =
      ((original.canvasY ?? original.yPct * source.height) / source.height) * target.height;

    const occupied = card.hidden ? [] : (pageOccupied.get(page) ?? []);
    const placed = findFlowPlacement(
      minX,
      maxRight - size.width,
      targetSpacing.marginY,
      preferredX,
      preferredY,
      size,
      occupied,
      targetSpacing.gap,
    );
    const layout = buildDesktopRect(original, page, placed, target);
    card.desktopLayout = layout;
    card.desktopLayoutsByViewport[targetKey] = { ...layout };
    if (!card.hidden) {
      pageOccupied.set(page, [...occupied, placed]);
    }
  }

  return next;
}
