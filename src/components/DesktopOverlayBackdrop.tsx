// 桌面态顶层覆盖模式幕布：
// - manual（快捷键 / 边缘热区 / 托盘触发）：显示全屏轻量半透明幕布，点空白或 Esc 退出；
// - cardPeek（点击背后暴露的工具元素触发）：不遮挡下方应用小窗，非工具区保持穿透，点应用/空白或 Esc 即还原。
import { useEffect, useState } from "react";
import { listenEvent, setDesktopOverlay } from "../shared/ipc";

type OverlayMode = "none" | "manual" | "cardPeek";

/**
 * 桌面态顶层覆盖幕布组件
 * 遵守低内存红线：仅使用 td-backdrop / td-surface，不使用大半径 blur
 */
export function DesktopOverlayBackdrop() {
  const [mode, setMode] = useState<OverlayMode>("none");

  useEffect(() => {
    let mounted = true;
    const unlistenMode = listenEvent("desktop:overlay-mode-changed", (nextMode) => {
      if (mounted) {
        setMode(nextMode);
      }
    });
    const unlistenLegacy = listenEvent("desktop:overlay-changed", (enabled) => {
      if (!mounted) {
        return;
      }
      setMode((prev) => {
        if (!enabled) {
          return "none";
        }
        return prev === "none" ? "manual" : prev;
      });
    });
    return () => {
      mounted = false;
      void unlistenMode.then((fn) => fn()).catch(() => {});
      void unlistenLegacy.then((fn) => fn()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (mode === "none") {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) {
        return;
      }
      // 若当前存在打开的模态框，优先交给模态框自身处理 Esc，避免误退覆盖态
      if (document.querySelector('[data-hit-region="modal"]')) {
        return;
      }
      event.preventDefault();
      setMode("none");
      void setDesktopOverlay(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [mode]);

  if (mode === "none") {
    return null;
  }

  const exitOverlay = () => {
    setMode("none");
    void setDesktopOverlay(false);
  };

  return (
    <>
      {mode === "manual" && (
        <div
          role="button"
          tabIndex={-1}
          aria-label="退出桌面态置顶覆盖"
          data-testid="desktop-overlay-backdrop"
          onClick={exitOverlay}
          className="fixed inset-0 z-0 td-backdrop cursor-default transition-opacity duration-150"
        />
      )}
      <div
        data-hit-region="floating-pill"
        data-testid="desktop-overlay-pill"
        className="fixed top-3 left-1/2 -translate-x-1/2 z-[75] flex items-center gap-2 rounded-full px-3 py-1 td-surface border td-border-soft text-[0.6875rem] text-[var(--td-text-secondary)] shadow-sm select-none"
      >
        <span>
          {mode === "cardPeek"
            ? "置顶显示中 · 点击应用/空白或按 Esc 还原"
            : "桌面态覆盖中 · 点击空白或按 Esc 返回桌面"}
        </span>
        <button
          type="button"
          onClick={exitOverlay}
          aria-label="返回桌面"
          className="rounded-full px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--td-text-primary)] hover:td-surface-hover transition"
        >
          收起
        </button>
      </div>
    </>
  );
}
