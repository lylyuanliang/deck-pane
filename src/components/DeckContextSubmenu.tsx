// 主题化右键菜单通用二级级联子菜单：支持左右/上下视口自动翻折、分组分隔线与键盘导航
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { CustomContextMenuAction } from "../shared/nativeContextMenu";

const VIEWPORT_PADDING = 8;
const SUBMENU_GAP = 6;
const DEFAULT_SUBMENU_WIDTH = 272;

export interface DeckContextSubmenuItem {
  id: string;
  label: string;
  shortcut?: string;
  icon: ReactNode;
  danger?: boolean;
  primary?: boolean;
  group?: string;
  onTrigger: () => void | Promise<void>;
}

export interface DeckContextSubmenuProps {
  parentRect: DOMRect;
  actions: CustomContextMenuAction[];
  activeIndex: number;
  renderIcon: (icon: CustomContextMenuAction["icon"]) => ReactNode;
  onHoverItem: (index: number) => void;
  onTriggerAction: (action: CustomContextMenuAction) => void | Promise<void>;
  onMouseEnterMenu: () => void;
  onMouseLeaveMenu: () => void;
}

/** 按默认 / 命名分组 / 危险项拆分二级菜单渲染段 */
function buildSubmenuSections(
  actions: CustomContextMenuAction[],
): Array<Array<{ action: CustomContextMenuAction; flatIndex: number }>> {
  const defaultItems: Array<{ action: CustomContextMenuAction; flatIndex: number }> = [];
  const namedGroups = new Map<
    string,
    Array<{ action: CustomContextMenuAction; flatIndex: number }>
  >();
  const dangerItems: Array<{ action: CustomContextMenuAction; flatIndex: number }> = [];

  actions.forEach((action, flatIndex) => {
    const entry = { action, flatIndex };
    if (action.danger) {
      dangerItems.push(entry);
    } else if (action.group) {
      const bucket = namedGroups.get(action.group);
      if (bucket) {
        bucket.push(entry);
      } else {
        namedGroups.set(action.group, [entry]);
      }
    } else {
      defaultItems.push(entry);
    }
  });

  return [defaultItems, ...namedGroups.values(), dangerItems].filter(
    (section) => section.length > 0,
  );
}

/** 计算子菜单在视口内的停靠坐标，贴右边缘自动向左翻折，贴底边自动向上抬起 */
export function resolveSubmenuCoords(
  parentRect: Pick<DOMRect, "left" | "right" | "top">,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): { left: number; top: number; origin: string } {
  const vpW = Math.max(viewportWidth || 0, 320);
  const vpH = Math.max(viewportHeight || 0, 240);
  const openRightLeft = parentRect.right + SUBMENU_GAP;
  const openLeftLeft = parentRect.left - menuWidth - SUBMENU_GAP;
  const overflowRight = openRightLeft + menuWidth + VIEWPORT_PADDING > vpW;
  const flipLeft = overflowRight && openLeftLeft >= VIEWPORT_PADDING;
  const rawLeft = flipLeft ? openLeftLeft : openRightLeft;
  const maxLeft = Math.max(VIEWPORT_PADDING, vpW - menuWidth - VIEWPORT_PADDING);
  const left = Math.round(Math.max(VIEWPORT_PADDING, Math.min(maxLeft, rawLeft)));

  const rawTop = parentRect.top - 8;
  const maxTop = Math.max(VIEWPORT_PADDING, vpH - menuHeight - VIEWPORT_PADDING);
  const flipUp = rawTop + menuHeight + VIEWPORT_PADDING > vpH;
  const top = Math.round(Math.max(VIEWPORT_PADDING, Math.min(maxTop, rawTop)));

  return {
    left,
    top,
    origin: `${flipUp ? "bottom" : "top"} ${flipLeft ? "right" : "left"}`,
  };
}

/** 右键菜单级联二级子面板 */
export function DeckContextSubmenu({
  parentRect,
  actions,
  activeIndex,
  renderIcon,
  onHoverItem,
  onTriggerAction,
  onMouseEnterMenu,
  onMouseLeaveMenu,
}: DeckContextSubmenuProps) {
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{
    left: number;
    top: number;
    origin: string;
  }>(() =>
    resolveSubmenuCoords(
      parentRect,
      DEFAULT_SUBMENU_WIDTH,
      Math.min(420, actions.length * 36 + 32),
      typeof window !== "undefined" ? window.innerWidth : 1280,
      typeof window !== "undefined" ? window.innerHeight : 720,
    ),
  );

  const sections = useMemo(() => buildSubmenuSections(actions), [actions]);

  useLayoutEffect(() => {
    const rect = submenuRef.current?.getBoundingClientRect();
    const width = rect && rect.width > 0 ? rect.width : DEFAULT_SUBMENU_WIDTH;
    const height =
      rect && rect.height > 0 ? rect.height : Math.min(420, actions.length * 36 + 32);
    setCoords(
      resolveSubmenuCoords(
        parentRect,
        width,
        height,
        window.innerWidth,
        window.innerHeight,
      ),
    );
  }, [actions.length, parentRect]);

  return (
    <div
      ref={submenuRef}
      role="menu"
      data-testid="deck-context-submenu"
      data-hit-region="modal"
      onMouseDown={(event) => event.stopPropagation()}
      onMouseEnter={onMouseEnterMenu}
      onMouseLeave={onMouseLeaveMenu}
      style={{
        position: "fixed",
        left: `${coords.left}px`,
        top: `${coords.top}px`,
        transformOrigin: coords.origin,
      }}
      className="td-context-menu z-[97] w-[272px] max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] overflow-y-auto rounded-2xl p-1.5 select-none"
    >
      {sections.map((section, sectionIdx) => (
        <div key={`sub-section-${sectionIdx}`}>
          {sectionIdx > 0 && <div className="td-context-menu-divider" />}
          <div className="space-y-1 py-0.5">
            {section.map(({ action, flatIndex }) => {
              const isActive = activeIndex === flatIndex;
              return (
                <button
                  key={action.id}
                  type="button"
                  role="menuitem"
                  data-testid={`ctx-sub-item-${action.id}`}
                  data-active={isActive ? "true" : "false"}
                  onMouseEnter={() => onHoverItem(flatIndex)}
                  onClick={() => void onTriggerAction(action)}
                  className={`td-context-menu-item w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-xl text-left text-xs cursor-pointer ${
                    action.danger ? "td-context-menu-danger" : ""
                  } ${action.primary ? "font-semibold" : "font-normal"}`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span className="shrink-0">{renderIcon(action.icon)}</span>
                    <span className="truncate">{action.label}</span>
                  </span>
                  {action.shortcut && (
                    <span className="text-[0.6875rem] tabular-nums text-[var(--td-text-muted)] opacity-80 shrink-0">
                      {action.shortcut}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
