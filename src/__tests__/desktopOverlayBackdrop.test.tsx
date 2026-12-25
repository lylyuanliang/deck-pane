// 桌面态顶层覆盖幕布组件单元测试
import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopOverlayBackdrop } from "../components/DesktopOverlayBackdrop";

const mockState = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => void>(),
  setDesktopOverlay: vi.fn<(enabled: boolean) => Promise<void>>(),
}));

vi.mock("../shared/ipc", () => ({
  listenEvent: vi.fn(async (event: string, cb: (payload: unknown) => void) => {
    mockState.handlers.set(event, cb);
    return () => {
      mockState.handlers.delete(event);
    };
  }),
  setDesktopOverlay: (enabled: boolean) => mockState.setDesktopOverlay(enabled),
}));

describe("DesktopOverlayBackdrop", () => {
  beforeEach(() => {
    mockState.handlers.clear();
    mockState.setDesktopOverlay.mockReset();
    mockState.setDesktopOverlay.mockResolvedValue(undefined);
  });

  it("默认隐藏，收到 overlay-changed=true 后显示幕布并支持点击空白退出", () => {
    render(<DesktopOverlayBackdrop />);
    expect(screen.queryByTestId("desktop-overlay-backdrop")).toBeNull();

    act(() => {
      mockState.handlers.get("desktop:overlay-changed")?.(true);
    });
    const backdrop = screen.getByTestId("desktop-overlay-backdrop");
    expect(backdrop).toBeTruthy();

    fireEvent.click(backdrop);
    expect(mockState.setDesktopOverlay).toHaveBeenCalledWith(false);
    expect(screen.queryByTestId("desktop-overlay-backdrop")).toBeNull();
  });

  it("cardPeek 模式不渲染全屏遮挡幕布，仅显示轻提示条且支持 Esc 还原", () => {
    render(<DesktopOverlayBackdrop />);
    act(() => {
      mockState.handlers.get("desktop:overlay-mode-changed")?.("cardPeek");
    });

    expect(screen.queryByTestId("desktop-overlay-backdrop")).toBeNull();
    expect(screen.getByTestId("desktop-overlay-pill")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(mockState.setDesktopOverlay).toHaveBeenCalledWith(false);
    expect(screen.queryByTestId("desktop-overlay-pill")).toBeNull();
  });

  it("按 Escape 退出覆盖态；存在模态框时优先交给模态框处理", () => {
    render(
      <div>
        <div data-hit-region="modal" id="fake-modal" />
        <DesktopOverlayBackdrop />
      </div>,
    );
    act(() => {
      mockState.handlers.get("desktop:overlay-mode-changed")?.("manual");
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(mockState.setDesktopOverlay).not.toHaveBeenCalled();

    document.getElementById("fake-modal")?.remove();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(mockState.setDesktopOverlay).toHaveBeenCalledWith(false);
    expect(screen.queryByTestId("desktop-overlay-backdrop")).toBeNull();
  });
});
