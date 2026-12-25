// 桌面双态与虚拟桌面设置区块（归属「常规与交互」）以及桌面布局模式选择区块（归属「外观与布局 → 桌面与布局」）
// 从 SettingsApp 独立拆出，遵守单文件体积规范并复用 --td-* 令牌工具类
import type { DesktopLayoutMode, DockSettings, DualModeStyle } from "../shared/types";

interface DualModeSettingsSectionProps {
  settings: DockSettings;
  onUpdate: (next: DockSettings) => void;
}

const DUAL_MODE_OPTIONS: ReadonlyArray<{
  id: DualModeStyle;
  label: string;
  detail: string;
}> = [
  {
    id: "drawer",
    label: "侧边态抽屉（默认）",
    detail: "从停靠边或居中滑出独立抽屉，不遮挡整个屏幕",
  },
  {
    id: "overlay",
    label: "桌面态置顶覆盖",
    detail: "直接抬升桌面画布覆盖应用（含点击背后卡片直浮），Esc 或点非工具区还原",
  },
];

const LAYOUT_MODE_OPTIONS: ReadonlyArray<{
  id: DesktopLayoutMode;
  label: string;
  detail: string;
}> = [
  {
    id: "grid",
    label: "经典栅格（默认）",
    detail: "严格对齐固定节距栅格与间距，保持卡片原始尺寸",
  },
  {
    id: "elastic",
    label: "弹性卡片自适应",
    detail: "含 DPI 缩放档案键、压缩间隙优先、固定小卡限幅缩放、窄屏流式不重叠",
  },
];

/** 渲染虚拟桌面固定与双态展现形式（归属「常规与交互」） */
export function DualModeSettingsSection({
  settings,
  onUpdate,
}: DualModeSettingsSectionProps) {
  const dualModeStyle = settings.dualModeStyle ?? "drawer";

  return (
    <>
      <label className="py-3 flex items-center justify-between gap-4 cursor-pointer">
        <div>
          <div className="font-medium">在所有虚拟桌面上显示</div>
          <div className="text-[0.6875rem] text-[var(--td-text-secondary)]">
            开启后 Win+Tab 新建虚拟桌面时复用同一桌面画布（不增加进程与内存）
          </div>
        </div>
        <input
          type="checkbox"
          data-testid="virtual-desktop-pin-toggle"
          checked={settings.showOnAllVirtualDesktops ?? true}
          onChange={(e) =>
            onUpdate({
              ...settings,
              showOnAllVirtualDesktops: e.target.checked,
            })
          }
          className="td-switch"
        />
      </label>

      <div className="py-3 space-y-2.5">
        <div>
          <div className="font-medium">双态展现形式</div>
          <div className="text-[0.6875rem] text-[var(--td-text-secondary)]">
            决定快捷键、边缘热区与托盘图标呼出的呈现方式（两者均复用同一份卡片数据）
          </div>
        </div>
        <div
          className="grid grid-cols-2 gap-2"
          role="group"
          aria-label="双态展现形式"
        >
          {DUAL_MODE_OPTIONS.map((option) => {
            const selected = dualModeStyle === option.id;
            return (
              <button
                key={option.id}
                type="button"
                data-testid={`dual-mode-style-${option.id}`}
                aria-pressed={selected}
                onClick={() => {
                  if (selected) return;
                  onUpdate({
                    ...settings,
                    dualModeStyle: option.id,
                  });
                }}
                className={`rounded-xl p-3 text-left border transition ${
                  selected
                    ? "border-[var(--td-accent)] bg-[var(--td-accent)] text-[var(--td-on-accent)]"
                    : "td-border-soft td-surface-item hover:td-surface-hover"
                }`}
              >
                <span className="block font-semibold">{option.label}</span>
                <span className="block text-[0.6875rem] mt-1 opacity-80">
                  {option.detail}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}

/** 渲染桌面布局模式选择器（归属「外观与布局 → 桌面与布局」） */
export function DesktopLayoutModeSection({
  settings,
  onUpdate,
}: DualModeSettingsSectionProps) {
  const layoutMode = settings.desktopLayoutMode ?? "grid";

  return (
    <div className="space-y-2.5">
      <div>
        <div className="font-medium">桌面布局模式</div>
        <div className="text-[0.6875rem] text-[var(--td-text-secondary)]">
          「弹性卡片自适应」按分辨率与 DPI 缩放记录独立档案，空间收窄时优先压缩间距并按卡片类型弹性伸缩
        </div>
      </div>
      <div
        className="grid grid-cols-2 gap-2"
        role="group"
        aria-label="桌面布局模式"
      >
        {LAYOUT_MODE_OPTIONS.map((option) => {
          const selected = layoutMode === option.id;
          return (
            <button
              key={option.id}
              type="button"
              data-testid={`desktop-layout-mode-${option.id}`}
              aria-pressed={selected}
              onClick={() => {
                if (selected) return;
                onUpdate({
                  ...settings,
                  desktopLayoutMode: option.id,
                });
              }}
              className={`rounded-xl p-3 text-left border transition ${
                selected
                  ? "border-[var(--td-accent)] bg-[var(--td-accent)] text-[var(--td-on-accent)]"
                  : "td-border-soft td-surface-item hover:td-surface-hover"
              }`}
            >
              <span className="block font-semibold">{option.label}</span>
              <span className="block text-[0.6875rem] mt-1 opacity-80">
                {option.detail}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
