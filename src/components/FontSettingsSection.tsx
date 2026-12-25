// 字体与字号设置区块：智能分类排序、浮层选字器、字号分段/滑杆与并排实时预览
//
// 为什么要从 SettingsApp 里拆出来：设置窗主组件已经很长，而这块的交互
// （浮层、悬停试看、分类过滤）自带一套局部状态，独立成一个组件更好维护，
// 排序与分类也做成纯函数，单测可以脱离渲染直接验证。
import { useEffect, useMemo, useRef, useState } from "react";
import type { DockSettings } from "../shared/types";
import {
  DEFAULT_FONT_MONO_STACK,
  clampFontScale,
  resolveFontFamilyStack,
} from "../shared/themeEngine";

/** 字体分类：中文推荐 → 等宽编程 → 西文 / 其它，顺序即展示优先级 */
export type FontCategory = "cjk" | "mono" | "latin";

/** 分类的展示名与说明 */
export const FONT_CATEGORY_LABELS: Record<FontCategory, string> = {
  cjk: "中文推荐",
  mono: "等宽编程",
  latin: "西文 / 其它",
};

/** 分类展示顺序：中文永远在最前，避免被截断丢掉 */
const CATEGORY_RANK: Record<FontCategory, number> = {
  cjk: 0,
  mono: 1,
  latin: 2,
};

/** 常见中文家族名（大小写不敏感，前缀或包含匹配） */
const CJK_FAMILY_HINTS = [
  "microsoft yahei",
  "microsoft jhenghei",
  "simsun",
  "nsimsun",
  "simhei",
  "simkai",
  "kaiti",
  "fangsong",
  "dengxian",
  "pingfang",
  "source han",
  "noto sans cjk",
  "noto serif cjk",
  "lxgw",
  "harmonyos",
  "sarasa",
  "mingliu",
  "youyuan",
  "stsong",
];

/** 常见等宽编程字体（大小写不敏感，前缀或包含匹配） */
const MONO_FAMILY_HINTS = [
  "cascadia",
  "consolas",
  "jetbrains mono",
  "fira code",
  "source code pro",
  "courier new",
  "courier",
  "inconsolata",
  "hack",
  "victor mono",
];

/** 字形变体后缀词：这类名字通常是同一家族的衍生子字重，排在同类末尾 */
const DERIVED_WEIGHT_WORDS = new Set([
  "light",
  "semilight",
  "extralight",
  "ultralight",
  "condensed",
  "semibold",
  "demibold",
  "bold",
  "black",
  "heavy",
  "thin",
  "italic",
  "oblique",
  "regular",
  "medium",
]);

/** 是否包含中文字符（含扩展 A 区与兼容区） */
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

/**
 * 按字体家族名自动分类：中文推荐 / 等宽编程 / 西文与其它
 *
 * 判定顺序刻意是「中文优先」：`Microsoft YaHei UI` 这类名字本身没有中文，
 * 但它显然属于中文家族，不能被后面的 `Mono` / `Code` 规则抢走。
 */
export function classifyFontFamily(name: string): FontCategory {
  const raw = (name ?? "").trim();
  if (!raw) {
    return "latin";
  }
  if (CJK_CHAR_RE.test(raw)) {
    return "cjk";
  }
  const lower = raw.toLowerCase();
  if (CJK_FAMILY_HINTS.some((hint) => lower.includes(hint))) {
    return "cjk";
  }
  if (
    MONO_FAMILY_HINTS.some((hint) => lower.includes(hint)) ||
    lower.includes("mono") ||
    lower.includes("code")
  ) {
    return "mono";
  }
  return "latin";
}

/**
 * 是否是同一家族的衍生子字重（如 `Bahnschrift Light` / `Segoe UI Semibold`）
 *
 * 这类条目数量极多且彼此高度相似，全部堆在列表最前面会把真正想找的字体顶下去，
 * 所以统一压到同类末尾。
 */
export function isDerivedFontVariant(name: string): boolean {
  const parts = (name ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return false;
  }
  // Bahnschrift 家族在 Windows 上会注册一长串 Light / SemiBold / Condensed 变体，
  // 连基础名一起压到后段，避免它们在列表开头刷屏
  if (parts[0] === "bahnschrift") {
    return true;
  }
  if (parts.length < 2) {
    return false;
  }
  return DERIVED_WEIGHT_WORDS.has(parts[parts.length - 1]);
}

/**
 * 中文优先排序：先按分类（中文推荐 → 等宽编程 → 西文 / 其它），
 * 同类内把衍生子字重压到后面，最后按名称（小写）字典序稳定排列。
 */
export function sortFontFamilies(fonts: string[]): string[] {
  return [...fonts].sort((a, b) => {
    const categoryDiff =
      CATEGORY_RANK[classifyFontFamily(a)] - CATEGORY_RANK[classifyFontFamily(b)];
    if (categoryDiff !== 0) {
      return categoryDiff;
    }
    const derivedDiff =
      Number(isDerivedFontVariant(a)) - Number(isDerivedFontVariant(b));
    if (derivedDiff !== 0) {
      return derivedDiff;
    }
    const lowerA = a.toLowerCase();
    const lowerB = b.toLowerCase();
    if (lowerA !== lowerB) {
      return lowerA < lowerB ? -1 : 1;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * 按分类 + 关键词筛选（关键词大小写不敏感，先筛后截断）
 *
 * 注意顺序：必须先筛再截断，否则 200 条上限会把后面的中文字体挤掉。
 */
export function filterFontFamilies(
  fonts: string[],
  category: FontCategory | "all",
  keyword: string,
): string[] {
  const query = keyword.trim().toLowerCase();
  return fonts.filter((name) => {
    if (category !== "all" && classifyFontFamily(name) !== category) {
      return false;
    }
    if (!query) {
      return true;
    }
    return name.toLowerCase().includes(query);
  });
}

/** 快捷预设候选：只有本机确实装了才占名额 */
const FONT_PRESET_CANDIDATES: Array<{ label: string; family: string }> = [
  { label: "思源黑体", family: "Source Han Sans SC" },
  { label: "Segoe UI", family: "Segoe UI" },
  { label: "霞鹜文楷", family: "LXGW WenKai" },
  { label: "HarmonyOS Sans", family: "HarmonyOS Sans SC" },
];

/** 精选预设最多占几个快捷位 */
const FONT_PRESET_LIMIT = 3;

/** 字号快捷档位 */
const SCALE_PRESETS: Array<{ label: string; scale: number }> = [
  { label: "紧凑 90%", scale: 0.9 },
  { label: "标准 100%", scale: 1 },
  { label: "舒适 115%", scale: 1.15 },
  { label: "大字 125%", scale: 1.25 },
];

/** 浮层列表最多渲染多少项（排序在前，所以截断不会丢掉中文字体） */
const FONT_LIST_RENDER_LIMIT = 200;

/**
 * 从已排序列表里挑出本次要渲染的条目：先按分类/关键词筛，再截断
 *
 * 顺序必须是「先筛后截断」：反过来的话，200 条上限会在中文字体之前
 * 被大量西文字体占满，用户就再也看不到中文字体了。
 */
export function pickVisibleFonts(
  sortedFonts: string[],
  category: FontCategory | "all",
  keyword: string,
  limit: number = FONT_LIST_RENDER_LIMIT,
): string[] {
  return filterFontFamilies(sortedFonts, category, keyword).slice(0, limit);
}

/** 分类快捷胶囊（`all` 表示不过滤） */
const CATEGORY_TABS: Array<{ id: FontCategory | "all"; label: string }> = [
  { id: "all", label: "全部" },
  { id: "cjk", label: FONT_CATEGORY_LABELS.cjk },
  { id: "mono", label: FONT_CATEGORY_LABELS.mono },
  { id: "latin", label: FONT_CATEGORY_LABELS.latin },
];

/** 触发器与预览卡共用的对照样字 */
const SAMPLE_LONG = "你好世界 · Deck Pane 桌面工作台 · AaBb 1234";
/** 候选项行内右侧的短样字 */
const SAMPLE_SHORT = "你好世界 · AaBb 123";

interface FontSettingsSectionProps {
  /** 当前全局设置（用于拼装下一次提交） */
  settings: DockSettings;
  /** 本机已安装字体名（由设置窗按需加载后传入） */
  systemFonts: string[];
  fontsLoading?: boolean;
  fontsError?: string | null;
  /** 立即写盘：点选字体、点「恢复默认」、点字号档位 */
  onCommit: (next: DockSettings, notice?: string) => void;
  /** 滑杆：本地即时生效 + 防抖写盘 */
  onScaleLive: (next: DockSettings) => void;
}

/**
 * 字体与字号设置区块
 *
 * 交互骨架：预设芯片 → 当前字体触发器卡片（点击展开浮层选字器）→ 字号分段/滑杆 + 并排预览。
 */
export function FontSettingsSection({
  settings,
  systemFonts,
  fontsLoading = false,
  fontsError = null,
  onCommit,
  onScaleLive,
}: FontSettingsSectionProps) {
  const activeFontFamily = settings.fontFamily ?? "";
  const activeFontScale = clampFontScale(settings.fontScale);
  const dirty = activeFontFamily !== "" || activeFontScale !== 1;

  const [open, setOpen] = useState(false);
  const [keyword, setKeyword] = useState("");
  const [category, setCategory] = useState<FontCategory | "all">("all");
  /** 悬停试看的字体：仅影响预览，不写盘 */
  const [hoverFont, setHoverFont] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  /** 打开浮层时把焦点交给搜索框，键盘用户可以直接输入过滤 */
  useEffect(() => {
    if (!open) {
      setHoverFont(null);
      return;
    }
    searchRef.current?.focus();
  }, [open]);

  /** 点击外部 / 按 Escape 收起浮层 */
  useEffect(() => {
    if (!open) {
      return;
    }
    const onDocDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  /** 已排序的本机字体（中文优先） */
  const sortedFonts = useMemo(() => sortFontFamilies(systemFonts), [systemFonts]);

  /** 本机确实安装了的精选预设 */
  const installedPresets = useMemo(() => {
    if (sortedFonts.length === 0) {
      return [];
    }
    const installed = new Set(sortedFonts.map((name) => name.toLowerCase()));
    return FONT_PRESET_CANDIDATES.filter((preset) =>
      installed.has(preset.family.toLowerCase()),
    ).slice(0, FONT_PRESET_LIMIT);
  }, [sortedFonts]);

  /** 浮层列表：先按分类/关键词筛，再按排序截断 */
  const visibleFonts = useMemo(
    () => pickVisibleFonts(sortedFonts, category, keyword),
    [sortedFonts, category, keyword],
  );

  /** 当前生效字体的分类（用于触发器上的标签） */
  const activeCategory = activeFontFamily
    ? classifyFontFamily(activeFontFamily)
    : "cjk";
  /** 触发器上展示的字体名 */
  const activeLabel = activeFontFamily || "系统默认";
  /** 触发器样字要用的字体：悬停优先，否则当前字体 */
  const displayFontFamily = hoverFont ?? activeFontFamily;
  const displayStack = resolveFontFamilyStack(displayFontFamily);
  const displayCategory = hoverFont
    ? classifyFontFamily(hoverFont)
    : activeCategory;

  /** 提交一次字体变更并收起浮层 */
  const commitFontFamily = (family: string, notice?: string) => {
    setOpen(false);
    setHoverFont(null);
    if (family === activeFontFamily) {
      return;
    }
    onCommit({ ...settings, fontFamily: family }, notice);
  };

  const chipBase =
    "px-2.5 py-1 rounded-lg border text-[0.6875rem] transition cursor-pointer";

  return (
    <div
      data-testid="font-section"
      className="rounded-xl td-border-soft border p-3 space-y-3"
    >
      {/* ---------- 标题与恢复默认 ---------- */}
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-medium text-[var(--td-text-primary)]">
            字体
          </h3>
          <p className="text-[0.6875rem] text-[var(--td-text-secondary)] mt-0.5">
            作用于桌面卡片、边缘抽屉、设置中心及提醒胶囊，调用本机已安装字体实时渲染
          </p>
        </div>
        {dirty && (
          <button
            type="button"
            data-testid="font-reset-default"
            onClick={() =>
              onCommit({ ...settings, fontFamily: "", fontScale: 1 }, "字体与字号已恢复默认")
            }
            className="shrink-0 text-[0.625rem] text-[var(--td-accent)] hover:underline"
          >
            恢复默认
          </button>
        )}
      </div>

      {/* ---------- 快捷预设芯片 ---------- */}
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          data-testid="font-preset-system"
          onClick={() => commitFontFamily("", "字体已切换为系统默认")}
          className={`${chipBase} ${
            activeFontFamily === ""
              ? "text-[var(--td-accent)] border-[var(--td-accent)] td-surface-item"
              : "text-[var(--td-text-secondary)] td-border-soft hover:border-[var(--td-accent)]"
          }`}
        >
          系统默认
        </button>
        <button
          type="button"
          data-testid="font-preset-yahei"
          onClick={() => commitFontFamily("Microsoft YaHei UI", "字体已切换为微软雅黑 UI")}
          className={`${chipBase} ${
            activeFontFamily === "Microsoft YaHei UI"
              ? "text-[var(--td-accent)] border-[var(--td-accent)] td-surface-item"
              : "text-[var(--td-text-secondary)] td-border-soft hover:border-[var(--td-accent)]"
          }`}
        >
          微软雅黑 UI
        </button>
        {installedPresets.map((preset) => (
          <button
            key={preset.family}
            type="button"
            data-testid={`font-preset-${preset.family}`}
            onClick={() =>
              commitFontFamily(preset.family, `字体已切换为「${preset.label}」`)
            }
            className={`${chipBase} ${
              activeFontFamily === preset.family
                ? "text-[var(--td-accent)] border-[var(--td-accent)] td-surface-item"
                : "text-[var(--td-text-secondary)] td-border-soft hover:border-[var(--td-accent)]"
            }`}
          >
            {preset.label}
          </button>
        ))}
      </div>

      {/* ---------- 当前字体触发器卡片 + 浮层选字器 ---------- */}
      <div ref={rootRef} className="relative">
        <button
          type="button"
          data-testid="font-picker-trigger"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="flex w-full items-center gap-3 rounded-xl td-surface-item border td-border-soft px-3 py-2 text-left transition hover:border-[var(--td-accent)]"
        >
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-[0.75rem] font-medium text-[var(--td-text-primary)]">
                {hoverFont ?? activeLabel}
              </span>
              <span
                data-testid="font-active-category"
                className="shrink-0 rounded-full border px-1.5 py-[1px] text-[0.5625rem] text-[var(--td-text-muted)] td-border-soft"
              >
                {FONT_CATEGORY_LABELS[displayCategory]}
              </span>
              {hoverFont && (
                <span
                  data-testid="font-hover-hint"
                  className="shrink-0 rounded-full px-1.5 py-[1px] text-[0.5625rem] text-[var(--td-on-accent)]"
                  style={{ background: "var(--td-accent)" }}
                >
                  悬停试看
                </span>
              )}
            </span>
            <span
              data-testid="font-trigger-sample"
              style={{ fontFamily: displayStack }}
              className="mt-0.5 block truncate text-[0.6875rem] text-[var(--td-text-secondary)]"
            >
              {SAMPLE_LONG}
            </span>
          </span>
          <span
            className="shrink-0 rounded-lg border border-[var(--td-accent)] px-2 py-1 text-[0.625rem] text-[var(--td-accent)]"
            aria-hidden
          >
            选择本机字体 ▾
          </span>
        </button>

        {open && (
          <div
            data-testid="font-popover"
            data-hit-region="modal"
            role="dialog"
            aria-label="选择本机字体"
            className="absolute left-0 top-full z-40 mt-2 w-full max-w-[760px] rounded-xl border td-border-soft p-2.5 shadow-lg space-y-2"
            // 浮层盖在密集文字之上：用令牌色做近乎不透明的底，避免下层文字透上来
            style={{ backgroundColor: "rgb(var(--td-card-rgb) / 0.995)" }}
          >
            <div className="flex items-center gap-2">
              <input
                ref={searchRef}
                type="search"
                data-testid="font-search-input"
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="搜索本机字体（按名称过滤）"
                className="min-w-0 flex-1 rounded-lg border td-border-soft td-input-surface px-2.5 py-1.5 text-[0.6875rem] text-[var(--td-text-primary)] outline-none focus:border-[var(--td-accent)]"
              />
              <button
                type="button"
                data-testid="font-popover-close"
                onClick={() => setOpen(false)}
                className="shrink-0 rounded-lg border td-border-soft px-2 py-1.5 text-[0.625rem] text-[var(--td-text-secondary)] transition hover:text-[var(--td-text-primary)]"
              >
                收起
              </button>
            </div>

            <div className="flex flex-wrap gap-1">
              {CATEGORY_TABS.map((tab) => {
                const selected = category === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    data-testid={`font-category-${tab.id}`}
                    onClick={() => setCategory(tab.id)}
                    className={`rounded-full border px-2 py-[2px] text-[0.625rem] transition ${
                      selected
                        ? "border-[var(--td-accent)] text-[var(--td-on-accent)]"
                        : "td-border-soft text-[var(--td-text-secondary)] hover:border-[var(--td-accent)]"
                    }`}
                    style={selected ? { background: "var(--td-accent)" } : undefined}
                  >
                    {tab.label}
                  </button>
                );
              })}
              <span className="ml-auto self-center text-[0.5625rem] font-mono text-[var(--td-text-muted)]">
                {visibleFonts.length}
                {filterFontFamilies(sortedFonts, category, keyword).length >
                FONT_LIST_RENDER_LIMIT
                  ? "+"
                  : ""}{" "}
                款
              </span>
            </div>

            {fontsLoading ? (
              <p className="px-1 py-2 text-[0.625rem] text-[var(--td-text-secondary)]">
                正在读取本机字体…
              </p>
            ) : fontsError ? (
              <p className="px-1 py-2 text-[0.625rem] text-[var(--td-warning)]">
                读取本机字体失败：{fontsError}
              </p>
            ) : sortedFonts.length === 0 ? (
              <p className="px-1 py-2 text-[0.625rem] text-[var(--td-text-secondary)]">
                未读取到本机字体，将使用系统默认字体栈
              </p>
            ) : visibleFonts.length === 0 ? (
              <p className="px-1 py-2 text-[0.625rem] text-[var(--td-text-secondary)]">
                没有匹配的字体，换个关键词或分类试试
              </p>
            ) : (
              <div
                data-testid="font-list"
                className="max-h-[260px] space-y-1 overflow-y-auto pr-0.5"
                onMouseLeave={() => setHoverFont(null)}
              >
                {visibleFonts.map((name) => {
                  const isActive = name === activeFontFamily;
                  const tag = classifyFontFamily(name);
                  return (
                    <button
                      key={name}
                      type="button"
                      data-testid={`font-option-${name}`}
                      onMouseEnter={() => setHoverFont(name)}
                      onFocus={() => setHoverFont(name)}
                      onBlur={() => setHoverFont(null)}
                      onClick={() =>
                        commitFontFamily(name, `字体已切换为「${name}」`)
                      }
                      className={`flex w-full items-center gap-3 rounded-lg border px-2.5 py-1.5 text-left transition hover:td-surface-hover ${
                        isActive
                          ? "border-[var(--td-accent)] td-surface-item"
                          : "td-border-soft hover:border-[var(--td-accent)]"
                      }`}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span
                          className={`truncate text-[0.6875rem] ${
                            isActive
                              ? "text-[var(--td-accent)]"
                              : "text-[var(--td-text-primary)]"
                          }`}
                        >
                          {name}
                        </span>
                        <span className="shrink-0 rounded-full border px-1.5 py-[1px] text-[0.5625rem] text-[var(--td-text-muted)] td-border-soft">
                          {FONT_CATEGORY_LABELS[tag]}
                        </span>
                      </span>
                      <span
                        style={{ fontFamily: resolveFontFamilyStack(name) }}
                        className="shrink-0 text-[0.6875rem] text-[var(--td-text-secondary)]"
                      >
                        {SAMPLE_SHORT}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* ---------- 字号缩放：左控件 / 右并排预览 ---------- */}
      <div className="grid grid-cols-2 gap-3 items-stretch">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[0.6875rem] font-medium text-[var(--td-text-secondary)]">
              全局字号缩放
            </span>
            <span className="text-[0.6875rem] font-mono text-[var(--td-text-secondary)]">
              {Math.round(activeFontScale * 100)}%
            </span>
          </div>

          {/* 一体化分段胶囊 */}
          <div
            role="group"
            aria-label="字号快捷档位"
            className="flex overflow-hidden rounded-lg border td-border-soft"
          >
            {SCALE_PRESETS.map((preset) => {
              const selected = Math.abs(activeFontScale - preset.scale) < 0.001;
              return (
                <button
                  key={preset.scale}
                  type="button"
                  data-testid={`font-scale-preset-${Math.round(preset.scale * 100)}`}
                  onClick={() => onCommit({ ...settings, fontScale: preset.scale })}
                  className={`flex-1 px-1 py-1.5 text-[0.625rem] transition ${
                    selected
                      ? "text-[var(--td-on-accent)]"
                      : "text-[var(--td-text-secondary)] hover:text-[var(--td-text-primary)]"
                  }`}
                  style={selected ? { background: "var(--td-accent)" } : undefined}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <input
            type="range"
            min={85}
            max={130}
            step={5}
            value={Math.round(activeFontScale * 100)}
            aria-label="全局字号缩放"
            data-testid="font-scale-slider"
            onChange={(event) => {
              // 拖动时即时刷新界面，停手 160ms 后再落盘并广播四窗口
              onScaleLive({
                ...settings,
                fontScale: clampFontScale(Number(event.target.value) / 100),
              });
            }}
            className="w-full accent-[var(--td-accent)]"
          />
          <div className="flex items-center justify-between text-[0.5625rem] font-medium text-[var(--td-text-muted)]">
            <span>85%</span>
            <span>100%</span>
            <span>130%</span>
          </div>
        </div>

        {/* 迷你实时卡片预览：跟随当前（或悬停试看）的字体与缩放 */}
        <div
          data-testid="font-preview-sheet"
          style={{ fontFamily: displayStack }}
          className="flex flex-col justify-between rounded-lg border td-border-soft td-surface-item p-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-[0.75rem] font-semibold text-[var(--td-text-primary)]">
              预览卡片 · 待办清单
            </span>
            <span className="shrink-0 text-[0.625rem] text-[var(--td-text-muted)]">
              {hoverFont ? "试看中" : "10:24"}
            </span>
          </div>
          <p className="mt-1 text-[0.6875rem] leading-relaxed text-[var(--td-text-secondary)]">
            正文文字随字号缩放同步变化，布局尺寸与卡片网格保持不变。
          </p>
          <div className="mt-1.5 flex items-center gap-1.5">
            <span className="rounded-md px-2 py-0.5 text-[0.625rem] text-[var(--td-on-accent)]" style={{ background: "var(--td-accent)" }}>
              完成
            </span>
            <span className="rounded-md border td-border-soft px-2 py-0.5 text-[0.625rem] text-[var(--td-text-secondary)]">
              稍后
            </span>
            <span
              style={{ fontFamily: DEFAULT_FONT_MONO_STACK }}
              className="rounded-md px-2 py-0.5 text-[0.625rem] text-[var(--td-text-muted)]"
            >
              00:25
            </span>
          </div>
        </div>
      </div>

      <p className="text-[0.625rem] text-[var(--td-text-secondary)]">
        只缩放文字大小（px → rem），不改动卡片宽高、磁贴格子与桌面命中区；
        提醒胶囊与磁贴格子会做上限保护，避免文字被截断。
      </p>
    </div>
  );
}
