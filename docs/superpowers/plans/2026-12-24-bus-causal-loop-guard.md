# 消息总线自动化因果防环与 AI 完成通知 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给消息总线/自动化链路增加可证明终止的因果传播预算，并在 AI 回合完成或失败时发布总线事件与一次性胶囊通知。

**Architecture:** 用 tokio task-local `BusCausalContext` 在 `dispatch_bus_call` / `publish_bus_event` / 自动化派发任务之间传播 `rootEventId`、`lastEventId`、`depth` 与 `suppressAutomations`。`publish_bus_event` 在入队后计算子事件深度，并对超深度或 `suppressAutomations` 的链路跳过自动化派发；`BusRuntime.automation_guard` 提供按根事件的动作预算与 `(root, rule)` 去重。AI 完成通知由 `run_chat_turn` 终态直接调用 `reminder.notify`，并在抑制自动化的因果上下文中执行。

**Tech Stack:** Rust 2021、tokio task-local、tauri AppHandle、SQLite（沿用现有 store）。

## Global Constraints

- 不修改 `MAX_BUS_HOP` 语义；本轮增加的是事件→自动化传播的深度预算。
- 不在日志/事件/通知中输出 API Key 或完整工具输出；通知摘要截断并只取最终文本简短片段，失败只给通用文案。
- `ai.*` 事件保持 `source.kind = "ai"`，`dispatch_matching_automations` 继续跳过 AI 来源。
- 不运行 `npm run build` / `tauri build`，不 git commit。
- 新文件 ≤600 行，注释中文，关键路径补单测。

### Task 1: 因果上下文与自动化守卫

**Files:**
- Create: `src-tauri/src/bus/causal.rs`
- Modify: `src-tauri/src/bus/mod.rs`
- Test: `src-tauri/src/bus/causal.rs` 内 `#[cfg(test)]`

**Interfaces:**
- `pub struct BusCausalContext { pub root_event_id: String, pub last_event_id: String, pub depth: u32, pub suppress_automations: bool }`
- `pub async fn with_causal_context<F: Future>(context: BusCausalContext, future: F) -> F::Output`
- `pub fn current_causal_context() -> Option<BusCausalContext>`
- `pub fn new_call_context(trace_id: &str, call_id: &str) -> BusCausalContext`
- `pub fn new_suppressed_context(id: &str) -> BusCausalContext`
- `pub struct AutomationGuard`（`try_consume(root, rule, now_ms) -> AutomationGuardDecision`，`blocked_count()`）

**Steps:**
- [x] 先写失败单测：同根同规则只允许一次；同根不同规则累计到 `MAX_AUTOMATION_ACTIONS_PER_ROOT` 后拒绝；不同根互不影响；TTL 过期后释放；task-local 继承与 `suppress_automations` 保留。
- [x] 运行 `cargo test --manifest-path src-tauri/Cargo.toml bus::causal::` 确认因模块缺失/行为缺失失败。
- [x] 实现上述结构、常量（`MAX_AUTOMATION_EVENT_DEPTH = 4`、`MAX_AUTOMATION_ACTIONS_PER_ROOT = 8`、TTL 10 分钟）与测试辅助查询。
- [x] 运行同命令确认通过。

### Task 2: 接入总线路由器与自动化派发

**Files:**
- Modify: `src-tauri/src/bus/router.rs`（`BusRuntime`、`publish_bus_event`、`dispatch_bus_call`）
- Modify: `src-tauri/src/ai/extras.rs`（`dispatch_matching_automations` 接收 `BusCausalContext`，执行动作前消费守卫并在 scoped task 中运行）

**Interfaces:**
- `BusRuntime::try_consume_automation(&self, root_event_id: &str, rule_id: &str, now_ms: i64) -> AutomationGuardDecision`
- `BusRuntime::automation_guard_blocked_count(&self) -> u64`
- `publish_bus_event` 对没有父上下文的事件用 `record.id` 作为 root、depth=0；有父上下文时 root 不变、depth=parent.depth+1、parent=parent.last_event_id。
- `dispatch_bus_call` 若已有 task-local 上下文则保留，否则用新调用上下文（root 不依赖外部主题）。
- `dispatch_matching_automations` 跳过 `source.kind=ai`、vault、`suppress_automations`、depth > `MAX_AUTOMATION_EVENT_DEPTH`；每条规则先消费 `BusRuntime` 守卫，拒绝时打印仅含 rule/root 原因的日志并跳过。

**Steps:**
- [x] 写失败测试：构造深度超限/抑制上下文的上下文链函数测试（可直接测试 causal helper 的 `event_chain_context` / `allows_automation_dispatch` 纯函数）。
- [x] 运行单测确认失败。
- [x] 实现 `publish_bus_event` / `dispatch_bus_call` / 自动化派发接线。
- [x] 运行 `cargo test --manifest-path src-tauri/Cargo.toml bus::` 与 `cargo test --manifest-path src-tauri/Cargo.toml ai::extras::`。

### Task 3: AI 回合终态事件与胶囊通知

**Files:**
- Modify: `src-tauri/src/ai/orchestrator.rs`
- Modify: `src-tauri/src/ai/types.rs`（若加 `notify_on_turn_complete`）
- Modify: `src-tauri/src/commands/ai.rs`（设置归一化若需要）
- Modify: `src/shared/aiIpc.ts`、`src/components/AiSettingsPanel.tsx`、相关测试（若做开关 UI）
- Test: `src-tauri/src/ai/orchestrator.rs`（摘要截断/通知条件判定纯函数测试）、`src/__tests__/aiSettingsPanel.test.tsx`（若做开关 UI）

**Interfaces:**
- 常量/纯函数：`should_notify_ai_turn(status, duration_ms, tool_count) -> bool` 或等价函数；阈值 `AI_TURN_NOTIFY_THRESHOLD_MS = 15_000`（失败总是通知）。
- 终态成功/失败时：
  - `publish_bus_event` 发布 `ai.turn.completed` / `ai.turn.failed`，payload 含 `sessionId`、`requestId`、`status`、`durationMs`、`toolCount`、`title`、截断 `summary`；`source.kind="ai"`。
  - 满足条件时在 `new_suppressed_context(&format!("ai-turn-{request_id}"))` 作用域内调用 `dispatch_bus_call` 到 `reminder-board/reminder.notify`：`delivery: "capsule"`、`idempotencyKey: format!("ai-turn-{request_id}")`，标题「AI 任务完成」/「AI 任务执行失败」，正文仅短摘要 + 会话标题。
- 成功通知在最终消息保存与 `Done` 事件之后触发；用户取消不通知；失败通知用于 provider error / 最大工具轮次超限等明确错误终态。

**Steps:**
- [x] 写失败单测：`should_notify_ai_turn` 对短耗时成功返回 false、长耗时或失败返回 true；摘要截断不超上限；若加设置，默认值与归一化测试。
- [x] 运行相关单测确认失败。
- [x] 实现终态 helper 与调用点；若开关 UI 工作量超预期，则只保留默认开关字段与后端判断，保证类型一致并补测试。
- [x] 运行后端相关单测与前端类型/单测。

### Task 4: 全量验证与交接

**Files:**
- Update: `docs/handoffs/bus-automation-loop-guard.md`
- Update: `docs/handoffs/ai-waiting-status.md`（若相关）

**Steps:**
- [x] `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`
- [x] `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
- [x] `cargo test --manifest-path src-tauri/Cargo.toml`
- [x] `npx tsc --noEmit`
- [x] `npx vitest run`
- [x] `git diff --check`
- [x] 回写 handoff：修改文件、决策、验证结果、未决问题与恢复入口；不执行构建、不提交 git。
