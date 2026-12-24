// 提醒来源展示辅助：区分内置 AI、外部 AI/应用与插件来源，供胶囊和提醒面板复用
import type { ReminderView } from "./ipc";

export type ReminderSourceTone = "ai" | "external" | "plugin";

export interface ReminderSourceInfo {
  tone: ReminderSourceTone;
  /** 胶囊等紧凑区域使用的短标签 */
  label: string;
  /** 悬停提示中使用的完整来源说明 */
  detail: string;
}

export function getReminderSourceInfo(
  view: Pick<ReminderView, "sourceKind" | "sourceName" | "producerCardId">,
): ReminderSourceInfo | null {
  const name = view.sourceName?.trim();
  if (view.sourceKind === "ai") {
    return {
      tone: "ai",
      label: "AI 助手",
      detail: name ? `内置 AI 助手通知 · ${name}` : "内置 AI 助手通知",
    };
  }
  if (view.sourceKind === "external") {
    const externalName =
      name || view.producerCardId.replace(/^ext:/, "").trim() || "外部应用";
    return {
      tone: "external",
      label: `外部 · ${externalName}`,
      detail: `外部来源通知 · ${externalName}`,
    };
  }
  if (view.sourceKind === "plugin" && name) {
    return {
      tone: "plugin",
      label: `插件 · ${name}`,
      detail: `插件通知 · ${name}`,
    };
  }
  return null;
}

export function reminderSourceColor(tone: ReminderSourceTone): string {
  switch (tone) {
    case "ai":
      return "var(--td-accent)";
    case "external":
      return "var(--td-warning)";
    case "plugin":
      return "var(--td-text-muted)";
  }
}
