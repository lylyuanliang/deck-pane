//! AI 回合终态通知：发布总线完成/失败事件，并在长耗时或失败时直接触发一次性胶囊提醒

use serde_json::json;
use tauri::AppHandle;

use crate::bus::causal::with_causal_context;
use crate::bus::causal::BusCausalContext;
use crate::bus::contract::BusCallRequest;
use crate::bus::contract::BusPublishInput;
use crate::bus::contract::BusSource;
use crate::bus::contract::BusTarget;
use crate::bus::router::dispatch_bus_call;
use crate::bus::router::publish_bus_event;

/// 成功回合触发胶囊提醒的耗时阈值（毫秒）
pub const AI_TURN_NOTIFY_THRESHOLD_MS: u64 = 15_000;
/// 胶囊通知正文使用的摘要最大字符数
pub const AI_TURN_NOTIFY_SUMMARY_CHARS: usize = 120;
/// 总线事件 payload 中摘要最大字符数
pub const AI_TURN_EVENT_SUMMARY_CHARS: usize = 200;

/// 判断一次 AI 回合是否需要弹胶囊提醒
pub fn should_notify_ai_turn(enabled: bool, succeeded: bool, duration_ms: u64) -> bool {
    enabled && (!succeeded || duration_ms >= AI_TURN_NOTIFY_THRESHOLD_MS)
}

/// 将模型最终回复压成单行摘要并截断，避免通知携带大段或换行内容
pub fn summarize_turn_text(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || max_chars == 0 {
        return String::new();
    }
    let mut chars = collapsed.chars();
    let mut out: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        out.push('…');
    }
    out
}

/// 回合终态统一出口：发布 `ai.turn.completed/failed` 总线事件，并按条件直接调用胶囊通知
#[allow(clippy::too_many_arguments)]
pub async fn publish_ai_turn_terminal(
    app: &AppHandle,
    session_id: &str,
    request_id: &str,
    session_title: &str,
    succeeded: bool,
    duration_ms: u64,
    tool_count: usize,
    summary_text: &str,
    notify_enabled: bool,
) {
    let status = if succeeded { "ok" } else { "failed" };
    let topic = if succeeded {
        "ai.turn.completed"
    } else {
        "ai.turn.failed"
    };
    let event_summary = if succeeded {
        summarize_turn_text(summary_text, AI_TURN_EVENT_SUMMARY_CHARS)
    } else {
        "AI 任务执行失败".to_string()
    };
    // AI 来源事件：自动化派发会按防自激规则跳过，同时因果守卫也会记录根预算
    let _ = publish_bus_event(
        app,
        BusPublishInput {
            topic: topic.to_string(),
            idempotency_key: Some(format!("ai-turn:{request_id}:{status}")),
            source: Some(BusSource {
                kind: "ai".to_string(),
                id: "builtin.ai".to_string(),
                name: Some("AI 助手".to_string()),
            }),
            payload: json!({
                "sessionId": session_id,
                "requestId": request_id,
                "title": session_title,
                "status": status,
                "durationMs": duration_ms,
                "toolCount": tool_count,
                "summary": event_summary,
            }),
            open_target: None,
        },
        None,
    );

    if !should_notify_ai_turn(notify_enabled, succeeded, duration_ms) {
        return;
    }

    let title = if succeeded {
        "AI 任务完成"
    } else {
        "AI 任务执行失败"
    };
    let short_summary = summarize_turn_text(summary_text, AI_TURN_NOTIFY_SUMMARY_CHARS);
    let body = if !succeeded {
        format!("会话「{session_title}」的任务执行失败，请回到 AI 助手查看详情。")
    } else if short_summary.is_empty() {
        format!("会话「{session_title}」的任务已完成。")
    } else {
        format!("会话「{session_title}」：{short_summary}")
    };
    let source = BusSource {
        kind: "ai".to_string(),
        id: "builtin.ai".to_string(),
        name: Some("AI 助手".to_string()),
    };
    let request = BusCallRequest {
        id: None,
        trace_id: None,
        hop: 0,
        source: Some(source.clone()),
        target: BusTarget {
            type_id: "reminder-board".to_string(),
            card_id: None,
            broadcast: false,
        },
        action: "reminder.notify".to_string(),
        kind: "command".to_string(),
        params: Some(json!({
            "title": title,
            "body": body,
            "delivery": "capsule",
            "idempotencyKey": format!("ai-turn:{request_id}"),
        })),
        idempotency_key: Some(format!("ai-turn:{request_id}")),
        timeout_ms: None,
    };
    // 该通知由后端直接调用提醒板完成；抑制标记保证提醒板发出的内部事件不再进入自动化
    let context = BusCausalContext::new_suppressed_context(&format!("ai-turn:{request_id}"));
    let _ = with_causal_context(context, dispatch_bus_call(app, request, Some(source))).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notify_only_when_enabled_and_long_or_failed() {
        assert!(!should_notify_ai_turn(false, true, 60_000));
        assert!(!should_notify_ai_turn(true, true, 5_000));
        assert!(should_notify_ai_turn(
            true,
            true,
            AI_TURN_NOTIFY_THRESHOLD_MS
        ));
        assert!(should_notify_ai_turn(true, false, 1_000));
    }

    #[test]
    fn summary_collapses_whitespace_and_truncates_by_chars() {
        assert_eq!(
            summarize_turn_text("  第一行\n\n第二行\t结束  ", 20),
            "第一行 第二行 结束"
        );
        assert_eq!(summarize_turn_text("一二三四五六", 4), "一二三四…");
        assert_eq!(summarize_turn_text("   ", 10), "");
        assert_eq!(summarize_turn_text("短句", 10), "短句");
    }
}
