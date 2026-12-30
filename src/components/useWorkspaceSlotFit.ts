import { useLayoutEffect, type RefObject } from "react";
import { findCardTypeContribution, resolveCardPrivacy } from "../shared/cardPrivacy";
import type { LoadedPlugin } from "../shared/ipc";
import type { WorkspaceCardSlot } from "../shared/sandboxWorkspace";
import type { CardInstance } from "../shared/types";
import "./workspaceSlotFit.css";

type VisibleSlot = { slot: WorkspaceCardSlot; card: CardInstance; active: boolean };

/** 只观察显式申请自然高度的可见槽位。外层按沙箱坐标定位，内层独立排版，可增长也可收缩。 */
export function useWorkspaceSlotFit(
  slots: VisibleSlot[],
  elements: RefObject<Map<string, HTMLDivElement>>,
  frame: RefObject<HTMLIFrameElement | null>,
  pluginId: string,
  plugins: LoadedPlugin[],
  canReadWorkspace: boolean,
) {
  useLayoutEffect(() => {
    const target = frame.current?.contentWindow;
    if (!canReadWorkspace || !target || typeof ResizeObserver === "undefined") return;
    const measured = new Map<HTMLElement, { slot: WorkspaceCardSlot; border: number; last: number }>();
    for (const { slot, card, active } of slots) {
      if (!active || !slot.fitMaxHeight || slot.expanded || card.hidden || resolveCardPrivacy(card, plugins)) continue;
      if (card.pluginTypeId) {
        const type = findCardTypeContribution(plugins, card.pluginTypeId);
        // 插件卡片省略 rendering 时默认为 sandbox（manifest.rs），不能按 DOM 自然高度测量，避免在 iframe 挂载前测到加载占位态覆盖 workspacePreferredHeight。
        if (!type || (type.rendering ?? "sandbox") !== "native") continue;
      } else if (card.kind === "plugin") {
        continue;
      }
      const wrapper = elements.current.get(card.id);
      const shell = wrapper?.querySelector<HTMLElement>('[data-td-preview="true"]');
      if (!wrapper || !shell || shell.dataset.tdCardShell === "shaped" || shell.querySelector("iframe")) continue;
      const style = getComputedStyle(wrapper);
      const border = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
      measured.set(shell, { slot, border, last: slot.height });
    }
    if (!measured.size) return;
    const observer = new ResizeObserver(entries => {
      if (frame.current?.contentWindow !== target) return;
      for (const entry of entries) {
        const shell = entry.target as HTMLElement;
        const record = measured.get(shell);
        if (!record || !shell.isConnected) continue;
        const { slot, border } = record;
        const size = entry.borderBoxSize?.[0]?.blockSize ?? shell.offsetHeight;
        if (!slot.fitMaxHeight || !size || !Number.isFinite(size)) continue;
        const height = Math.min(slot.fitMaxHeight, Math.ceil(size + border));
        if (height === record.last) continue;
        record.last = height;
        target.postMessage({
          type: "td-host-event", pluginId, event: "workspace.slotHeight",
          payload: {
            cardId: slot.cardId, width: slot.width, height, frameless: !!slot.frameless,
            fitMaxHeight: slot.fitMaxHeight,
          },
        }, "*");
      }
    });
    for (const [shell, { slot, border }] of measured) {
      shell.dataset.workspaceFit = "true";
      shell.style.setProperty("--td-slot-fit-limit", (slot.fitMaxHeight! - border) + "px");
      observer.observe(shell, { box: "border-box" });
    }
    return () => {
      observer.disconnect();
      for (const shell of measured.keys()) {
        delete shell.dataset.workspaceFit;
        shell.style.removeProperty("--td-slot-fit-limit");
      }
      measured.clear();
    };
  }, [slots, elements, frame, pluginId, plugins, canReadWorkspace]);
}
