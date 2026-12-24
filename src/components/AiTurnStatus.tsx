// AI 回合运行态提示条：明确区分等待模型、执行工具/脚本、等待确认与生成回复，并持续显示等待时长
import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { AiActiveToolInfo } from "../shared/aiIpc";

export type AiTurnPhase =
  | "waiting_model"
  | "waiting_after_tools"
  | "streaming"
  | "running_tool"
  | "waiting_confirm";

export interface AiTurnStatusProps {
  phase: AiTurnPhase;
  /** 当前阶段开始时间戳（毫秒） */
  since: number;
  activeTool?: AiActiveToolInfo | null;
}

const TOOL_TYPE_LABELS: Record<string, string> = {
  "quick-commands": "快捷命令",
  "todo-list": "待办",
  "reminder-board": "提醒",
  notes: "随笔",
  mail: "邮箱",
  clipboard: "剪贴板",
};

const TOOL_ACTION_LABELS: Record<string, string> = {
  "commands.run": "运行命令",
};

/** 将内部工具标识转为用户可读的动作名 */
export function describeActiveTool(tool: AiActiveToolInfo): string {
  const typeLabel = TOOL_TYPE_LABELS[tool.typeId] ?? (tool.typeId || "工具");
  const actionLabel =
    TOOL_ACTION_LABELS[tool.action] ??
    TOOL_ACTION_LABELS[`${tool.typeId}.${tool.action}`] ??
    (tool.action || "执行");
  return `${typeLabel} · ${actionLabel}`;
}

/** 格式化已等待时长（mm:ss） */
export function formatWaitElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function describeStatus(
  phase: AiTurnPhase,
  activeTool?: AiActiveToolInfo | null,
): { title: string; detail: string } {
  switch (phase) {
    case "waiting_model":
      return {
        title: "正在等待模型响应…",
        detail: "模型尚未返回内容；收到回复后会自动显示在这里。",
      };
    case "waiting_after_tools":
      return {
        title: "工具已执行完成，正在等待模型继续…",
        detail: "模型正在整理执行结果，稍后会自动继续输出。",
      };
    case "streaming":
      return {
        title: "模型正在回复…",
        detail: "回复仍在生成中，关闭放大预览不会中断。",
      };
    case "waiting_confirm":
      return {
        title: "等待你确认是否执行…",
        detail: "请在上方确认条中选择允许或拒绝；关闭预览不会丢失确认请求。",
      };
    case "running_tool": {
      const label = activeTool ? describeActiveTool(activeTool) : "工具";
      const isCommand = activeTool?.typeId === "quick-commands";
      return {
        title: `正在执行「${label}」…`,
        detail: isCommand
          ? "等待脚本返回结果；关闭放大预览不会中断，完成后会自动继续。"
          : "等待工具返回结果；关闭放大预览不会中断，完成后会自动继续。",
      };
    }
  }
}

/**
 * 回合等待状态条：放在消息区与输入框之间，预览消失重挂载后仍能根据后端快照恢复显示。
 */
export function AiTurnStatus({ phase, since, activeTool }: AiTurnStatusProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [phase, since]);

  const { title, detail } = describeStatus(phase, activeTool);
  const elapsed = formatWaitElapsed(now - since);

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="ai-turn-status"
      data-phase={phase}
      className="td-surface-item td-border-subtle flex shrink-0 items-start gap-2 rounded-xl border px-3 py-2 text-[var(--td-text-primary)]"
    >
      <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-[var(--td-accent)]" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
          <span className="text-[12px] font-medium">{title}</span>
          <span
            data-testid="ai-turn-elapsed"
            className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--td-text-muted)]"
          >
            已等待 {elapsed}
          </span>
        </div>
        <p className="text-[11px] leading-relaxed text-[var(--td-text-muted)]">{detail}</p>
      </div>
    </div>
  );
}
