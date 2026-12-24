//! 消息总线因果传播上下文与自动化防环守卫

use std::collections::{HashMap, HashSet};
use std::future::Future;

tokio::task_local! {
    /// 当前异步任务内的因果上下文；跨 await 保留、任务结束自动清理
    static BUS_CAUSAL_CONTEXT: BusCausalContext;
}

/// 自动化允许的最大因果传播深度（根事件为 0）
pub const MAX_AUTOMATION_EVENT_DEPTH: u32 = 4;
/// 单个根事件最多触发的自动化动作次数
pub const MAX_AUTOMATION_ACTIONS_PER_ROOT: usize = 8;
/// 根事件防环记录的 TTL（毫秒）
pub const ROOT_GUARD_TTL_MS: i64 = 10 * 60 * 1000;

/// 事件因果上下文：用于判定事件→自动化→事件传播是否形成环
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BusCausalContext {
    pub root_event_id: String,
    pub last_event_id: String,
    pub depth: u32,
    pub suppress_automations: bool,
}

impl BusCausalContext {
    pub fn new_call_context(trace_id: &str, call_id: &str) -> Self {
        Self {
            root_event_id: format!("call:{trace_id}"),
            last_event_id: format!("call:{call_id}"),
            depth: 0,
            suppress_automations: false,
        }
    }

    pub fn new_suppressed_context(id: &str) -> Self {
        Self {
            root_event_id: format!("suppressed:{id}"),
            last_event_id: id.to_string(),
            depth: 0,
            suppress_automations: true,
        }
    }
}

/// 自动化守卫结果
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutomationGuardDecision {
    Allow,
    DuplicateRule,
    BudgetExceeded,
}

impl AutomationGuardDecision {
    pub fn reason(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::DuplicateRule => "duplicate_rule",
            Self::BudgetExceeded => "root_budget_exceeded",
        }
    }
}

#[derive(Debug, Default)]
struct RootBudget {
    rules: HashSet<String>,
    actions: usize,
    last_seen_ms: i64,
}

/// 自动化防环守卫：按根事件去重规则并限制总动作数
#[derive(Debug, Default)]
pub struct AutomationGuard {
    roots: HashMap<String, RootBudget>,
    blocked: u64,
}

impl AutomationGuard {
    /// 判断当前根事件是否允许执行指定规则（先到先得）
    pub fn try_consume(
        &mut self,
        root_event_id: &str,
        rule_id: &str,
        now_ms: i64,
    ) -> AutomationGuardDecision {
        self.roots
            .retain(|_, budget| now_ms.saturating_sub(budget.last_seen_ms) <= ROOT_GUARD_TTL_MS);
        let budget = self.roots.entry(root_event_id.to_string()).or_default();
        budget.last_seen_ms = now_ms;
        if budget.rules.contains(rule_id) {
            self.blocked = self.blocked.saturating_add(1);
            return AutomationGuardDecision::DuplicateRule;
        }
        if budget.actions >= MAX_AUTOMATION_ACTIONS_PER_ROOT {
            self.blocked = self.blocked.saturating_add(1);
            return AutomationGuardDecision::BudgetExceeded;
        }
        budget.rules.insert(rule_id.to_string());
        budget.actions += 1;
        AutomationGuardDecision::Allow
    }

    pub fn blocked_count(&self) -> u64 {
        self.blocked
    }
}

/// 根据父上下文计算当前事件发布后的上下文；无父上下文时当前事件为新根
pub fn event_chain_context(parent: Option<&BusCausalContext>, event_id: &str) -> BusCausalContext {
    match parent {
        Some(parent) => BusCausalContext {
            root_event_id: parent.root_event_id.clone(),
            last_event_id: event_id.to_string(),
            depth: parent.depth.saturating_add(1),
            suppress_automations: parent.suppress_automations,
        },
        None => BusCausalContext {
            root_event_id: event_id.to_string(),
            last_event_id: event_id.to_string(),
            depth: 0,
            suppress_automations: false,
        },
    }
}

/// 判断当前事件是否允许继续派发自动化（深度与抑制标记）
pub fn allows_automation_dispatch(context: &BusCausalContext) -> bool {
    !context.suppress_automations && context.depth <= MAX_AUTOMATION_EVENT_DEPTH
}

/// 在当前异步任务作用域内传播因果上下文
pub async fn with_causal_context<F: Future>(context: BusCausalContext, future: F) -> F::Output {
    BUS_CAUSAL_CONTEXT.scope(context, future).await
}

/// 读取当前任务作用域的因果上下文（无则为 None）
pub fn current_causal_context() -> Option<BusCausalContext> {
    BUS_CAUSAL_CONTEXT.try_with(Clone::clone).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guard_dedupes_same_rule_per_root_and_separates_roots() {
        let mut guard = AutomationGuard::default();
        assert_eq!(
            guard.try_consume("root-1", "rule-1", 1_000),
            AutomationGuardDecision::Allow
        );
        assert_eq!(
            guard.try_consume("root-1", "rule-1", 2_000),
            AutomationGuardDecision::DuplicateRule
        );
        assert_eq!(
            guard.try_consume("root-1", "rule-2", 3_000),
            AutomationGuardDecision::Allow
        );
        assert_eq!(
            guard.try_consume("root-2", "rule-1", 4_000),
            AutomationGuardDecision::Allow
        );
    }

    #[test]
    fn guard_enforces_root_budget_and_expires_old_roots() {
        let mut guard = AutomationGuard::default();
        for index in 0..MAX_AUTOMATION_ACTIONS_PER_ROOT {
            assert_eq!(
                guard.try_consume("root-budget", &format!("rule-{index}"), 1_000),
                AutomationGuardDecision::Allow
            );
        }
        assert_eq!(
            guard.try_consume("root-budget", "rule-overflow", 1_000),
            AutomationGuardDecision::BudgetExceeded
        );
        // TTL 过期后同根同规则可以重新进入
        let expired_at = 1_000 + ROOT_GUARD_TTL_MS + 1;
        assert_eq!(
            guard.try_consume("root-budget", "rule-0", expired_at),
            AutomationGuardDecision::Allow
        );
    }

    #[test]
    fn event_chain_context_tracks_root_depth_and_suppression() {
        let root = event_chain_context(None, "event-root");
        assert_eq!(root.root_event_id, "event-root");
        assert_eq!(root.last_event_id, "event-root");
        assert_eq!(root.depth, 0);
        assert!(!root.suppress_automations);

        let child = event_chain_context(Some(&root), "event-child");
        assert_eq!(child.root_event_id, "event-root");
        assert_eq!(child.last_event_id, "event-child");
        assert_eq!(child.depth, 1);
        assert!(!child.suppress_automations);

        let suppressed = BusCausalContext::new_suppressed_context("ai-turn-1");
        let suppressed_child = event_chain_context(Some(&suppressed), "event-reminder");
        assert!(suppressed_child.suppress_automations);
        assert_eq!(suppressed_child.depth, 1);
        assert_eq!(suppressed_child.root_event_id, "suppressed:ai-turn-1");
    }

    #[test]
    fn current_context_is_none_outside_tokio_task_scope() {
        assert_eq!(current_causal_context(), None);
    }

    #[tokio::test]
    async fn causal_context_is_propagated_and_restored() {
        let context = event_chain_context(None, "event-scope");
        let observed =
            with_causal_context(context.clone(), async { current_causal_context() }).await;
        assert_eq!(observed, Some(context));
        assert_eq!(current_causal_context(), None);
    }

    #[test]
    fn automation_dispatch_requires_depth_budget_and_no_suppression() {
        let mut context = event_chain_context(None, "event-depth");
        assert!(allows_automation_dispatch(&context));
        context.depth = MAX_AUTOMATION_EVENT_DEPTH;
        assert!(allows_automation_dispatch(&context));
        context.depth = MAX_AUTOMATION_EVENT_DEPTH + 1;
        assert!(!allows_automation_dispatch(&context));
        context.depth = 0;
        context.suppress_automations = true;
        assert!(!allows_automation_dispatch(&context));
    }
}
