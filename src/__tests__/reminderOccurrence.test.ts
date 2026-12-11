// 触发点选取：动作必须打在界面上显示的那一条触发点上，否则 done/skip/snooze 会落到别的时间点，
// 前端 pending 过滤仍认为未处理，表现就是"点了没反应"。
import { describe, expect, it } from "vitest";
import {
  actionOccurrenceAt,
  activeSnoozeUntil,
  handledOccurrenceAts,
  unhandledFiredOccurrences,
} from "../shared/reminderOccurrence";
import type { ReminderView } from "../shared/ipc";

const FIXED_NOW = "2026-12-12T00:30:00.000Z";

function make(overrides: Partial<ReminderView> = {}): ReminderView {
  return {
    id: "rem-1",
    producerCardId: "card-todo",
    producerEntryId: "t1",
    title: "测试提醒",
    kind: "once",
    state: "active",
    nextFireAt: null,
    occurrences: [],
    ...overrides,
  };
}

describe("提醒触发点选取", () => {
  it("一次性提醒到点后 nextFireAt 为空，动作要打在 fired 的触发点上", () => {
    const item = make({
      occurrences: [{ at: "2026-12-12T00:26:00+08:00", state: "fired" }],
    });
    expect(actionOccurrenceAt(item, FIXED_NOW)).toBe("2026-12-12T00:26:00+08:00");
  });

  it("周期提醒既有已触发点又有下次触发点时，优先取已触发点", () => {
    const item = make({
      kind: "recurring",
      nextFireAt: "2026-12-12T18:36:00+08:00",
      occurrences: [{ at: "2026-12-11T18:36:00+08:00", state: "fired" }],
    });
    expect(actionOccurrenceAt(item, FIXED_NOW)).toBe("2026-12-11T18:36:00+08:00");
  });

  it("已处理的触发点不再参与：只剩下一次机会时取 nextFireAt", () => {
    const item = make({
      nextFireAt: "2026-12-12T09:00:00+08:00",
      occurrences: [
        { at: "2026-12-11T09:00:00+08:00", state: "fired" },
        { at: "2026-12-11T09:00:00+08:00", state: "done" },
      ],
    });
    expect(handledOccurrenceAts(item).has("2026-12-11T09:00:00+08:00")).toBe(true);
    expect(unhandledFiredOccurrences(item)).toHaveLength(0);
    expect(actionOccurrenceAt(item, FIXED_NOW)).toBe("2026-12-12T09:00:00+08:00");
  });

  it("没有任何触发点时回落到当前时间，保证动作仍能落地", () => {
    expect(actionOccurrenceAt(make(), FIXED_NOW)).toBe(FIXED_NOW);
  });

  it("多个未处理触发点取最近一个（与界面显示一致）", () => {
    const item = make({
      occurrences: [
        { at: "2026-12-11T10:10:00+08:00", state: "fired" },
        { at: "2026-12-12T00:26:00+08:00", state: "fired" },
      ],
    });
    expect(actionOccurrenceAt(item, FIXED_NOW)).toBe("2026-12-12T00:26:00+08:00");
  });

  it("稍后时间仍在未来时返回，用于显示「已稍后 HH:MM」", () => {
    const item = make({
      occurrences: [
        {
          at: "2026-12-12T00:26:00+08:00",
          state: "snoozed",
          snoozeUntil: "2026-12-12T00:40:00+08:00",
        },
      ],
    });
    expect(activeSnoozeUntil(item, Date.parse("2026-12-12T00:30:00+08:00"))).toBe(
      "2026-12-12T00:40:00+08:00",
    );
    // 已经过期的稍后不再展示
    expect(activeSnoozeUntil(item, Date.parse("2026-12-12T01:00:00+08:00"))).toBeNull();
  });
});
