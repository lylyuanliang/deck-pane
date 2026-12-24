// 折叠态轮播：多条待提醒时按固定间隔切换，展开态停止轮播
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CAPSULE_ROTATE_MS, CapsuleCard, initialCapsuleState } from "../components/CapsuleCard";
import type { ReminderView } from "../shared/ipc";

const items = [1, 2, 3].map(
  (index) =>
    ({
      id: `rem-${index}`,
      producerCardId: "card-todo",
      producerEntryId: `t${index}`,
      title: `提醒 ${index}`,
      kind: "once",
      nextFireAt: `2026-12-10T09:0${index}:00+08:00`,
      occurrences: [],
      state: "active",
    }) as unknown as ReminderView,
);

function renderCapsule(expanded: boolean) {
  return render(
    <CapsuleCard
      items={items}
      state={{ ...initialCapsuleState, visible: true, expanded, unread: items.length }}
      onExpand={() => {}}
      onCollapse={() => {}}
      onAct={() => {}}
      onOpenSource={() => {}}
      onOpenSettings={() => {}}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("胶囊折叠态轮播", () => {
  it("每 4 秒切换到下一条，循环回第一条", () => {
    vi.useFakeTimers();
    renderCapsule(false);
    expect(screen.getByTestId("capsule-collapsed")).toHaveTextContent("提醒 1");
    act(() => {
      vi.advanceTimersByTime(CAPSULE_ROTATE_MS);
    });
    expect(screen.getByTestId("capsule-collapsed")).toHaveTextContent("提醒 2");
    act(() => {
      vi.advanceTimersByTime(CAPSULE_ROTATE_MS * 2);
    });
    expect(screen.getByTestId("capsule-collapsed")).toHaveTextContent("提醒 1");
  });

  it("常驻模式下无待提醒时渲染占位折叠胶囊", () => {
    render(
      <CapsuleCard
        items={[]}
        state={{ ...initialCapsuleState, visible: false }}
        pinned
        onExpand={() => {}}
        onCollapse={() => {}}
        onAct={() => {}}
        onOpenSource={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    expect(screen.getByTestId("capsule-pinned-empty")).toHaveTextContent("没有待提醒");
  });

  it("非常驻且无条目时不渲染任何内容", () => {
    const { container } = render(
      <CapsuleCard
        items={[]}
        state={{ ...initialCapsuleState, visible: false }}
        onExpand={() => {}}
        onCollapse={() => {}}
        onAct={() => {}}
        onOpenSource={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("展开态不轮播，保持全部条目可见", () => {
    vi.useFakeTimers();
    renderCapsule(true);
    act(() => {
      vi.advanceTimersByTime(CAPSULE_ROTATE_MS * 3);
    });
    expect(screen.getByTestId("capsule-expanded")).toHaveTextContent("待提醒 · 3");
  });

  it("展开态与折叠态标明内置 AI / 外部 AI 来源，便于区分不同通知提供方", () => {
    const aiReminder = {
      ...items[0],
      id: "rem-ai",
      producerCardId: "bus:builtin.ai",
      sourceKind: "ai",
      sourceName: "AI 助手",
      title: "AI 任务完成",
    } as unknown as ReminderView;
    const externalReminder = {
      ...items[1],
      id: "rem-ext",
      producerCardId: "ext:claude-code",
      sourceKind: "external",
      sourceName: "Claude Code",
      title: "外部任务完成",
    } as unknown as ReminderView;

    const { rerender } = render(
      <CapsuleCard
        items={[aiReminder]}
        state={{ ...initialCapsuleState, visible: true, expanded: true, unread: 1 }}
        onExpand={() => {}}
        onCollapse={() => {}}
        onAct={() => {}}
        onOpenSource={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    expect(screen.getByTestId("capsule-reminder-source")).toHaveAttribute(
      "data-source-kind",
      "ai",
    );
    expect(screen.getByTestId("capsule-reminder-source")).toHaveTextContent("AI 助手");
    expect(screen.getByTestId("capsule-reminder-source").querySelector("svg")).not.toBeNull();

    rerender(
      <CapsuleCard
        items={[externalReminder, aiReminder]}
        state={{ ...initialCapsuleState, visible: true, expanded: true, unread: 2 }}
        onExpand={() => {}}
        onCollapse={() => {}}
        onAct={() => {}}
        onOpenSource={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    const sourceBadges = screen.getAllByTestId("capsule-reminder-source");
    expect(sourceBadges[0]).toHaveAttribute("data-source-kind", "external");
    expect(sourceBadges[0]).toHaveTextContent("外部 · Claude Code");

    rerender(
      <CapsuleCard
        items={[aiReminder]}
        state={{ ...initialCapsuleState, visible: true, expanded: false, unread: 1 }}
        onExpand={() => {}}
        onCollapse={() => {}}
        onAct={() => {}}
        onOpenSource={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    expect(screen.getByTestId("capsule-collapsed-source")).toHaveTextContent("AI 助手");
  });
});
