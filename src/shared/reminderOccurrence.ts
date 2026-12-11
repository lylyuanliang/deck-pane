// 提醒「触发点」选取：胶囊与卡片动作必须打到同一个 occurrence_at 上。
//
// 背景（真机 bug）：调度器把 fired 事件写在 occurrence_at = 真实触发点（可能是
// "2026-12-11T10:10:00+08:00" 这种带本机时区偏移的串，也可能是前端写入的 ISO Z 串）。
// done / skip / snooze 通过 (reminder_id, occurrence_at, action) 归并，因此动作必须携带
// **同一个字符串**，否则事件落在另一个时间点上，前端 pending 过滤仍认为这条未处理，
// 用户看到的就是"按钮点了没反应"。
//
// 规则：优先打最近一个「已触发但未处理」的触发点；没有则打下次触发点；都没有才用当前时间。

import type { ReminderView } from "./ipc";

type Occurrence = ReminderView["occurrences"][number];

const HANDLED_STATES = new Set(["done", "skipped", "snoozed"]);

/** 已经处理过的触发点（字符串原样比较，不做时间解析——格式不同就代表不同触发点） */
export function handledOccurrenceAts(item: ReminderView): Set<string> {
  return new Set(
    item.occurrences
      .filter((occurrence) => HANDLED_STATES.has(occurrence.state))
      .map((occurrence) => occurrence.at),
  );
}

/** 已触发但尚无 done / skip / snooze 的触发点，按时间升序 */
export function unhandledFiredOccurrences(item: ReminderView): Occurrence[] {
  const handled = handledOccurrenceAts(item);
  return item.occurrences.filter(
    (occurrence) => occurrence.state === "fired" && !handled.has(occurrence.at),
  );
}

/**
 * 动作应该携带的 occurrence_at。
 *
 * - 有未处理的已触发点：取最近一个（与界面「已到点 HH:MM」显示的完全是同一个串）
 * - 否则取 nextFireAt（提前 10 分钟内就点了完成/跳过的情况）
 * - 都没有：用当前时间，保证动作仍然能落地
 */
export function actionOccurrenceAt(
  item: ReminderView,
  nowIso: string = new Date().toISOString(),
): string {
  const fired = unhandledFiredOccurrences(item);
  if (fired.length > 0) {
    return fired[fired.length - 1].at;
  }
  if (item.nextFireAt) {
    return item.nextFireAt;
  }
  return nowIso;
}

/** 最近一次「稍后」的目标时间（仍在未来时才返回），用于给用户可见反馈 */
export function activeSnoozeUntil(
  item: ReminderView,
  nowMs: number = Date.now(),
): string | null {
  const snoozed = item.occurrences.filter(
    (occurrence) => occurrence.state === "snoozed" && occurrence.snoozeUntil,
  );
  const latest = snoozed[snoozed.length - 1];
  if (!latest?.snoozeUntil) return null;
  const at = Date.parse(latest.snoozeUntil);
  if (!Number.isFinite(at) || at <= nowMs) return null;
  return latest.snoozeUntil;
}
