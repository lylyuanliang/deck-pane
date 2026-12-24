//! AI 助手模块：基础协议类型、DPAPI 密钥存储与进程内运行时状态

pub mod clipboard_vision;
pub mod context;
pub mod extras;
pub mod host_tools;
pub mod mcp;
pub mod mentions;
pub mod orchestrator;
pub mod providers;
pub mod secrets;
pub mod store;
pub mod tools;
pub mod turn_notify;
pub mod types;

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;
use tokio::sync::oneshot;
use tokio::sync::watch;

use crate::ai::types::AiActiveToolInfo;
use crate::ai::types::AiActiveTurnSnapshot;
use crate::ai::types::AiConfirmRequest;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// AI 进程内运行时状态（维护活跃流式请求的取消通道与待确认工具调用的挂起通道）
#[derive(Default)]
pub struct AiRuntime {
    /// 活跃流式请求取消信号表（key: request_id）
    active_streams: Mutex<HashMap<String, watch::Sender<bool>>>,
    /// 活跃流式请求所属会话表（key: request_id，value: session_id）
    active_stream_sessions: Mutex<HashMap<String, String>>,
    /// 活跃回合快照（key: request_id），供卡片重挂载后恢复阶段/进度/待确认请求
    active_turns: Mutex<HashMap<String, AiActiveTurnSnapshot>>,
    /// 挂起的人工确认通道表（key: confirm_id）
    pending_confirms: Mutex<HashMap<String, oneshot::Sender<bool>>>,
}

impl AiRuntime {
    /// 创建空的运行时状态容器
    pub fn new() -> Self {
        Self::default()
    }

    /// 登记一次新的流式请求并返回取消信号接收端（收到 `true` 表示请求已被取消）
    pub fn register_stream(&self, request_id: &str, session_id: &str) -> watch::Receiver<bool> {
        let (tx, rx) = watch::channel(false);
        if let Ok(mut guard) = self.active_streams.lock() {
            guard.insert(request_id.to_string(), tx);
        }
        if let Ok(mut guard) = self.active_stream_sessions.lock() {
            guard.insert(request_id.to_string(), session_id.to_string());
        }
        let now = now_ms();
        if let Ok(mut guard) = self.active_turns.lock() {
            guard.insert(
                request_id.to_string(),
                AiActiveTurnSnapshot {
                    request_id: request_id.to_string(),
                    session_id: session_id.to_string(),
                    phase: "waiting_model".to_string(),
                    content: String::new(),
                    started_at: now,
                    phase_started_at: now,
                    active_tool: None,
                    pending_confirm: None,
                    completed_tool_count: 0,
                },
            );
        }
        rx
    }

    /// 向指定流式请求发送取消信号（若存在且仍有监听端则返回 `true`）
    pub fn cancel_stream(&self, request_id: &str) -> bool {
        let Ok(guard) = self.active_streams.lock() else {
            return false;
        };
        guard
            .get(request_id)
            .map(|tx| tx.send(true).is_ok())
            .unwrap_or(false)
    }

    /// 流式请求结束后注销其取消通道
    pub fn unregister_stream(&self, request_id: &str) {
        if let Ok(mut guard) = self.active_streams.lock() {
            guard.remove(request_id);
        }
        if let Ok(mut guard) = self.active_stream_sessions.lock() {
            guard.remove(request_id);
        }
        if let Ok(mut guard) = self.active_turns.lock() {
            guard.remove(request_id);
        }
    }

    /// 指定会话当前是否存在进行中的流式请求（含等待工具执行/人工确认）
    pub fn has_active_stream_for_session(&self, session_id: &str) -> bool {
        self.active_stream_sessions
            .lock()
            .map(|guard| guard.values().any(|active| active == session_id))
            .unwrap_or(false)
    }

    /// 查询指定会话当前活跃回合的只读快照（无活跃回合返回 None）
    pub fn active_turn_for_session(&self, session_id: &str) -> Option<AiActiveTurnSnapshot> {
        self.active_turns.lock().ok().and_then(|guard| {
            guard
                .values()
                .find(|snapshot| snapshot.session_id == session_id)
                .cloned()
        })
    }

    /// 开始新一轮模型请求：清空上一轮文本与工具状态，阶段回到等待模型响应
    pub fn begin_model_round(&self, request_id: &str) {
        if let Ok(mut guard) = self.active_turns.lock() {
            if let Some(snapshot) = guard.get_mut(request_id) {
                snapshot.phase = "waiting_model".to_string();
                snapshot.content.clear();
                snapshot.phase_started_at = now_ms();
                snapshot.active_tool = None;
                snapshot.pending_confirm = None;
            }
        }
    }

    /// 累计当前轮模型输出文本，并将阶段切换为 streaming
    pub fn record_turn_text(&self, request_id: &str, delta: &str) {
        if let Ok(mut guard) = self.active_turns.lock() {
            if let Some(snapshot) = guard.get_mut(request_id) {
                if snapshot.phase != "streaming" {
                    snapshot.phase = "streaming".to_string();
                    snapshot.phase_started_at = now_ms();
                }
                snapshot.content.push_str(delta);
                snapshot.active_tool = None;
                snapshot.pending_confirm = None;
            }
        }
    }

    /// 标记某个工具开始执行（含随后等待人工确认的时间）
    pub fn set_running_tool(&self, request_id: &str, call_id: &str, type_id: &str, action: &str) {
        if let Ok(mut guard) = self.active_turns.lock() {
            if let Some(snapshot) = guard.get_mut(request_id) {
                let now = now_ms();
                snapshot.phase = "running_tool".to_string();
                snapshot.phase_started_at = now;
                snapshot.active_tool = Some(AiActiveToolInfo {
                    call_id: call_id.to_string(),
                    type_id: type_id.to_string(),
                    action: action.to_string(),
                    started_at: now,
                });
                snapshot.pending_confirm = None;
            }
        }
    }

    /// 记录当前等待用户确认的工具调用请求
    pub fn set_waiting_confirm(&self, request_id: &str, request: AiConfirmRequest) {
        if let Ok(mut guard) = self.active_turns.lock() {
            if let Some(snapshot) = guard.get_mut(request_id) {
                snapshot.phase = "waiting_confirm".to_string();
                snapshot.phase_started_at = now_ms();
                snapshot.pending_confirm = Some(request);
            }
        }
    }

    /// 确认请求已结束（同意/拒绝/取消/超时）：清空待确认并回到对应阶段
    pub fn clear_pending_confirm(&self, request_id: &str) {
        if let Ok(mut guard) = self.active_turns.lock() {
            if let Some(snapshot) = guard.get_mut(request_id) {
                snapshot.pending_confirm = None;
                snapshot.phase = if snapshot.active_tool.is_some() {
                    "running_tool".to_string()
                } else {
                    "waiting_model".to_string()
                };
                snapshot.phase_started_at = now_ms();
            }
        }
    }

    /// 一个工具执行完毕并落盘结果：累计完成数，等待模型继续下一轮
    pub fn complete_tool(&self, request_id: &str) {
        if let Ok(mut guard) = self.active_turns.lock() {
            if let Some(snapshot) = guard.get_mut(request_id) {
                snapshot.phase = "waiting_model".to_string();
                snapshot.phase_started_at = now_ms();
                snapshot.active_tool = None;
                snapshot.pending_confirm = None;
                snapshot.content.clear();
                snapshot.completed_tool_count = snapshot.completed_tool_count.saturating_add(1);
            }
        }
    }

    /// 登记一次待人工确认的工具调用并返回一次性结果接收端
    pub fn register_confirm(&self, confirm_id: &str) -> oneshot::Receiver<bool> {
        let (tx, rx) = oneshot::channel();
        if let Ok(mut guard) = self.pending_confirms.lock() {
            guard.insert(confirm_id.to_string(), tx);
        }
        rx
    }

    /// 提交人工确认决定并唤醒等待端（成功投递返回 `true`）
    pub fn resolve_confirm(&self, confirm_id: &str, approved: bool) -> bool {
        let tx = self
            .pending_confirms
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(confirm_id));
        tx.map(|sender| sender.send(approved).is_ok())
            .unwrap_or(false)
    }

    /// 丢弃超时的确认通道记录（释放资源并使接收端感知已取消）
    pub fn drop_confirm(&self, confirm_id: &str) {
        if let Ok(mut guard) = self.pending_confirms.lock() {
            guard.remove(confirm_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_register_cancel_and_unregister_flow() {
        let runtime = AiRuntime::new();
        let rx = runtime.register_stream("req-1", "sess-1");
        assert!(!*rx.borrow());
        assert!(runtime.has_active_stream_for_session("sess-1"));
        assert!(!runtime.has_active_stream_for_session("sess-2"));

        assert!(runtime.cancel_stream("req-1"));
        assert!(*rx.borrow());

        assert!(!runtime.cancel_stream("req-missing"));

        runtime.unregister_stream("req-1");
        assert!(!runtime.cancel_stream("req-1"));
        assert!(!runtime.has_active_stream_for_session("sess-1"));
    }

    #[test]
    fn active_turn_snapshot_tracks_phases_tool_and_cleanup() {
        let runtime = AiRuntime::new();
        let _rx = runtime.register_stream("req-1", "sess-1");
        let initial = runtime.active_turn_for_session("sess-1").unwrap();
        assert_eq!(initial.phase, "waiting_model");
        assert_eq!(initial.completed_tool_count, 0);

        runtime.record_turn_text("req-1", "第一段");
        runtime.record_turn_text("req-1", "第二段");
        let streaming = runtime.active_turn_for_session("sess-1").unwrap();
        assert_eq!(streaming.phase, "streaming");
        assert_eq!(streaming.content, "第一段第二段");

        runtime.set_running_tool("req-1", "call-1", "quick-commands", "commands.run");
        let running = runtime.active_turn_for_session("sess-1").unwrap();
        assert_eq!(running.phase, "running_tool");
        assert_eq!(
            running.active_tool.as_ref().map(|t| t.call_id.as_str()),
            Some("call-1")
        );

        runtime.set_waiting_confirm(
            "req-1",
            AiConfirmRequest {
                confirm_id: "cfm-1".to_string(),
                request_id: "req-1".to_string(),
                session_id: "sess-1".to_string(),
                type_id: "quick-commands".to_string(),
                action: "commands.run".to_string(),
                risk: "write".to_string(),
                reason: "测试".to_string(),
                params_preview: String::new(),
                provider_name: "测试".to_string(),
                is_local_model: false,
            },
        );
        let waiting = runtime.active_turn_for_session("sess-1").unwrap();
        assert_eq!(waiting.phase, "waiting_confirm");
        assert!(waiting.pending_confirm.is_some());

        runtime.clear_pending_confirm("req-1");
        runtime.complete_tool("req-1");
        let after_tool = runtime.active_turn_for_session("sess-1").unwrap();
        assert_eq!(after_tool.phase, "waiting_model");
        assert_eq!(after_tool.completed_tool_count, 1);
        assert!(after_tool.active_tool.is_none());
        assert!(after_tool.content.is_empty());

        runtime.unregister_stream("req-1");
        assert!(runtime.active_turn_for_session("sess-1").is_none());
    }

    #[test]
    fn confirm_register_resolve_and_drop_flow() {
        let runtime = AiRuntime::new();
        let mut rx = runtime.register_confirm("cfm-1");
        assert!(runtime.resolve_confirm("cfm-1", true));
        assert_eq!(rx.try_recv(), Ok(true));

        // 重复提交或未知 ID 返回 false
        assert!(!runtime.resolve_confirm("cfm-1", false));
        assert!(!runtime.resolve_confirm("cfm-missing", true));

        let mut rx_dropped = runtime.register_confirm("cfm-2");
        runtime.drop_confirm("cfm-2");
        assert!(rx_dropped.try_recv().is_err());
    }
}
