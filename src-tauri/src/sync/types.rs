// WebDAV 云同步核心类型模型、HLC 逻辑时钟与共享设置白名单
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::BTreeMap;

/// 默认远端同步基准目录
pub const DEFAULT_REMOTE_BASE_PATH: &str = "/deck-pane-sync/v1";

/// 合法自动轮询间隔白名单（分钟；0 表示仅手动/防抖触发）
const ALLOWED_POLL_INTERVALS: &[u32] = &[0, 15, 30, 60];

/// 混合逻辑时钟（HLC），用于跨设备因果偏序与并发 LWW 裁决
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hlc {
    pub wall_ms: i64,
    pub counter: u32,
    pub device_id: String,
}

impl Hlc {
    /// 构造指定时间戳、逻辑计数与设备标识的 HLC
    pub fn new(wall_ms: i64, counter: u32, device_id: impl Into<String>) -> Self {
        Self {
            wall_ms,
            counter,
            device_id: device_id.into(),
        }
    }

    /// 本地产生新事件时推进 HLC
    pub fn tick(&mut self, now_ms: i64) {
        let next_wall = self.wall_ms.max(now_ms);
        if next_wall == self.wall_ms {
            self.counter = self.counter.saturating_add(1);
        } else {
            self.wall_ms = next_wall;
            self.counter = 0;
        }
    }

    /// 观察到远端 HLC 时按标准 HLC 算法合并推进
    pub fn observe(&mut self, remote: &Hlc, now_ms: i64) {
        let next_wall = self.wall_ms.max(remote.wall_ms).max(now_ms);
        let next_counter = if next_wall == self.wall_ms && next_wall == remote.wall_ms {
            self.counter.max(remote.counter).saturating_add(1)
        } else if next_wall == self.wall_ms {
            self.counter.saturating_add(1)
        } else if next_wall == remote.wall_ms {
            remote.counter.saturating_add(1)
        } else {
            0
        };
        self.wall_ms = next_wall;
        self.counter = next_counter;
    }
}

impl PartialOrd for Hlc {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Hlc {
    fn cmp(&self, other: &Self) -> Ordering {
        self.wall_ms
            .cmp(&other.wall_ms)
            .then_with(|| self.counter.cmp(&other.counter))
            .then_with(|| self.device_id.cmp(&other.device_id))
    }
}

fn default_remote_base_path() -> String {
    DEFAULT_REMOTE_BASE_PATH.to_string()
}

fn default_true() -> bool {
    true
}

fn default_manifest_schema_version() -> u32 {
    1
}

fn default_sync_state() -> String {
    "disabled".to_string()
}

/// WebDAV 云同步用户配置（不含密码明文，密码仅存系统凭据库）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncConfig {
    pub enabled: bool,
    pub endpoint_url: String,
    #[serde(default = "default_remote_base_path")]
    pub remote_base_path: String,
    pub username: String,
    pub poll_interval_minutes: u32,
    #[serde(default = "default_true")]
    pub sync_notes: bool,
    #[serde(default = "default_true")]
    pub sync_reminders: bool,
    pub sync_clipboard_text: bool,
    #[serde(default = "default_true")]
    pub sync_shared_settings: bool,
    pub card_overrides: BTreeMap<String, bool>,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            endpoint_url: String::new(),
            remote_base_path: default_remote_base_path(),
            username: String::new(),
            poll_interval_minutes: 0,
            sync_notes: true,
            sync_reminders: true,
            sync_clipboard_text: false,
            sync_shared_settings: true,
            card_overrides: BTreeMap::new(),
        }
    }
}

impl SyncConfig {
    /// 规范化远端路径与轮询间隔，防止路径穿越和非法周期值
    pub fn normalize(&mut self) {
        self.endpoint_url = self.endpoint_url.trim().to_string();
        self.username = self.username.trim().to_string();

        let normalized_segments: Vec<&str> = self
            .remote_base_path
            .split(['/', '\\'])
            .map(str::trim)
            .filter(|seg| !seg.is_empty() && *seg != "." && *seg != "..")
            .collect();
        if normalized_segments.is_empty() {
            self.remote_base_path = default_remote_base_path();
        } else {
            self.remote_base_path = format!("/{}", normalized_segments.join("/"));
        }

        if !ALLOWED_POLL_INTERVALS.contains(&self.poll_interval_minutes) {
            self.poll_interval_minutes = 0;
        }
    }
}

/// 当前云同步运行状态快照（面向前端展示）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncStatus {
    /// 状态取值："idle" | "syncing" | "ok" | "error" | "disabled"
    #[serde(default = "default_sync_state")]
    pub state: String,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
    pub pulled_count: usize,
    pub pushed_count: usize,
    pub conflict_count: usize,
    pub skipped_oversize_count: usize,
    pub staged_card_count: usize,
    pub next_retry_at: Option<String>,
    /// 本机是否已保存 WebDAV 密码（仅状态标记，绝不回传密码内容）
    pub password_configured: bool,
    /// 已暂存但本机尚未安装对应插件的云端卡片摘要
    pub staged_cards: Vec<StagedCard>,
}

impl Default for SyncStatus {
    fn default() -> Self {
        Self {
            state: default_sync_state(),
            last_sync_at: None,
            last_error: None,
            pulled_count: 0,
            pushed_count: 0,
            conflict_count: 0,
            skipped_oversize_count: 0,
            staged_card_count: 0,
            next_retry_at: None,
            password_configured: false,
            staged_cards: Vec::new(),
        }
    }
}

/// 远端清单中单个分片的索引元数据
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ShardMeta {
    pub hash: String,
    pub size: usize,
    pub hlc: Hlc,
    pub updated_at: String,
    pub device_id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card_type_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unique: Option<bool>,
}

/// 远端同步总清单（manifest.json）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncManifest {
    #[serde(default = "default_manifest_schema_version")]
    pub schema_version: u32,
    pub revision: u64,
    pub hlc: Hlc,
    pub updated_at: String,
    pub shards: BTreeMap<String, ShardMeta>,
}

impl Default for SyncManifest {
    fn default() -> Self {
        Self {
            schema_version: default_manifest_schema_version(),
            revision: 0,
            hlc: Hlc::default(),
            updated_at: String::new(),
            shards: BTreeMap::new(),
        }
    }
}

/// 逻辑删除墓碑记录
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TombstoneEntry {
    pub key: String,
    pub hlc: Hlc,
    pub deleted_at: String,
}

/// 按数据域划分的墓碑集合
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TombstoneSet {
    pub cards: BTreeMap<String, TombstoneEntry>,
    pub items: BTreeMap<String, TombstoneEntry>,
    pub notes: BTreeMap<String, TombstoneEntry>,
    pub reminders: BTreeMap<String, TombstoneEntry>,
    pub clipboard: BTreeMap<String, TombstoneEntry>,
}

/// 本机尚未安装对应插件时暂存的远端卡片快照
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StagedCard {
    pub shard_key: String,
    pub card_id: String,
    pub card_type_id: String,
    pub title: String,
    pub unique: bool,
    pub source_device_id: String,
    pub updated_at: String,
    pub payload: Value,
}

/// 同步卡片勾选清单项（展示本地核心、内置、插件与远端未知类型）
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncChecklistItem {
    pub type_id: String,
    pub title: String,
    /// 来源类别："core" | "builtin" | "plugin" | "remote"
    pub origin: String,
    pub installed: bool,
    pub unique: bool,
    pub syncable: bool,
    pub default_enabled: bool,
    pub effective_enabled: bool,
    pub overridden: bool,
    pub reason: Option<String>,
}

/// 本机持久化同步状态文件（sync-state.json）
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncStateFile {
    pub device_id: String,
    pub device_name: String,
    pub hlc: Hlc,
    pub manifest_etag: Option<String>,
    pub manifest_revision: u64,
    pub last_gc_at_ms: i64,
    /// 远端 manifest 中已成功同步的分片哈希（用于判断远端是否变化）
    pub shard_hashes: BTreeMap<String, String>,
    /// 本地上次成功同步的内容哈希（忽略卡片 `_sync*` 元数据，用于判断本地是否变化）
    pub local_base_hashes: BTreeMap<String, String>,
    /// 按实体键记录最近一次成功同步的 HLC（提醒规则、剪贴板条目、共享设置等）
    pub entity_hlcs: BTreeMap<String, Hlc>,
    pub note_base_hashes: BTreeMap<String, String>,
    pub unique_card_bindings: BTreeMap<String, String>,
    pub staged_cards: BTreeMap<String, StagedCard>,
    /// 显式本地删除产生的待上传墓碑（如用户删除剪贴板条目）；本地配额淘汰不得写入此处
    pub pending_tombstones: TombstoneSet,
}

/// 可跨设备同步的设置白名单（严格隔离本机专属字段）
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SharedSettings {
    pub font_family: Option<String>,
    pub font_scale: Option<f64>,
    pub single_click_open: Option<bool>,
    pub card_opacity: Option<f64>,
    pub dock_edge: Option<String>,
    pub drawer_trigger: Option<String>,
    pub hover_debounce_ms: Option<u64>,
    pub hide_delay_ms: Option<u64>,
    pub fullscreen_quiet: Option<bool>,
    pub reminders_default_lead_minutes: Option<i64>,
    pub reminders_quiet_hours: Option<Value>,
    pub reminders_default_delivery: Option<String>,
}

fn set_value_if_changed(obj: &mut serde_json::Map<String, Value>, key: &str, value: Value) -> bool {
    if obj.get(key) == Some(&value) {
        return false;
    }
    obj.insert(key.to_string(), value);
    true
}

/// 从完整本机 settings JSON 中仅提取白名单共享字段
pub fn extract_shared_settings(settings_json: &Value) -> SharedSettings {
    let reminders = settings_json.get("reminders");
    SharedSettings {
        font_family: settings_json
            .get("fontFamily")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        font_scale: settings_json.get("fontScale").and_then(Value::as_f64),
        single_click_open: settings_json
            .get("singleClickOpen")
            .and_then(Value::as_bool),
        card_opacity: settings_json.get("cardOpacity").and_then(Value::as_f64),
        dock_edge: settings_json
            .get("dockEdge")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        drawer_trigger: settings_json
            .get("drawerTrigger")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        hover_debounce_ms: settings_json.get("hoverDebounceMs").and_then(Value::as_u64),
        hide_delay_ms: settings_json.get("hideDelayMs").and_then(Value::as_u64),
        fullscreen_quiet: settings_json
            .get("fullscreenQuiet")
            .and_then(Value::as_bool),
        reminders_default_lead_minutes: reminders
            .and_then(|r| r.get("defaultLeadMinutes"))
            .and_then(Value::as_i64),
        reminders_quiet_hours: reminders
            .and_then(|r| r.get("quietHours"))
            .filter(|v| !v.is_null())
            .cloned(),
        reminders_default_delivery: reminders
            .and_then(|r| r.get("defaultDelivery"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
    }
}

/// 将共享设置合并回本机 settings JSON，绝不改动本机专属字段；有变更时返回 true
pub fn apply_shared_settings(local_settings: &mut Value, shared: &SharedSettings) -> bool {
    let Some(root) = local_settings.as_object_mut() else {
        return false;
    };
    let mut changed = false;

    if let Some(ref font_family) = shared.font_family {
        changed |= set_value_if_changed(root, "fontFamily", Value::String(font_family.clone()));
    }
    if let Some(font_scale) = shared.font_scale {
        if font_scale.is_finite() {
            changed |= set_value_if_changed(root, "fontScale", Value::from(font_scale));
        }
    }
    if let Some(single_click_open) = shared.single_click_open {
        changed |= set_value_if_changed(root, "singleClickOpen", Value::Bool(single_click_open));
    }
    if let Some(card_opacity) = shared.card_opacity {
        if card_opacity.is_finite() {
            changed |= set_value_if_changed(root, "cardOpacity", Value::from(card_opacity));
        }
    }
    if let Some(ref dock_edge) = shared.dock_edge {
        changed |= set_value_if_changed(root, "dockEdge", Value::String(dock_edge.clone()));
    }
    if let Some(ref drawer_trigger) = shared.drawer_trigger {
        changed |=
            set_value_if_changed(root, "drawerTrigger", Value::String(drawer_trigger.clone()));
    }
    if let Some(hover_debounce_ms) = shared.hover_debounce_ms {
        changed |= set_value_if_changed(root, "hoverDebounceMs", Value::from(hover_debounce_ms));
    }
    if let Some(hide_delay_ms) = shared.hide_delay_ms {
        changed |= set_value_if_changed(root, "hideDelayMs", Value::from(hide_delay_ms));
    }
    if let Some(fullscreen_quiet) = shared.fullscreen_quiet {
        changed |= set_value_if_changed(root, "fullscreenQuiet", Value::Bool(fullscreen_quiet));
    }

    let has_reminder_updates = shared.reminders_default_lead_minutes.is_some()
        || shared.reminders_quiet_hours.is_some()
        || shared.reminders_default_delivery.is_some();
    if has_reminder_updates {
        let should_init = root.get("reminders").map(Value::is_null).unwrap_or(true);
        if should_init {
            root.insert("reminders".to_string(), Value::Object(Default::default()));
        }
        if let Some(reminders_obj) = root.get_mut("reminders").and_then(Value::as_object_mut) {
            if let Some(lead) = shared.reminders_default_lead_minutes {
                changed |=
                    set_value_if_changed(reminders_obj, "defaultLeadMinutes", Value::from(lead));
            }
            if let Some(ref quiet) = shared.reminders_quiet_hours {
                changed |= set_value_if_changed(reminders_obj, "quietHours", quiet.clone());
            }
            if let Some(ref delivery) = shared.reminders_default_delivery {
                changed |= set_value_if_changed(
                    reminders_obj,
                    "defaultDelivery",
                    Value::String(delivery.clone()),
                );
            }
        }
    }

    changed
}

/// 提醒发生事件记录（随提醒同步记录携带）
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ReminderSyncEvent {
    pub occurrence_at: String,
    pub action: String,
    pub at: String,
    pub note: Option<String>,
}

/// 提醒同步记录（供 Task 5 复用）
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ReminderSyncRecord {
    pub producer_card_id: String,
    pub producer_card_unique_key: Option<String>,
    pub source_entry_id: String,
    pub title: String,
    pub body: Option<String>,
    pub kind: String,
    pub fire_at: Option<String>,
    pub recurrence: Option<Value>,
    pub state: String,
    pub paused_at: Option<String>,
    pub archived_at: Option<String>,
    pub delivery: Option<String>,
    pub open_target: Option<Value>,
    pub payload: Option<Value>,
    pub events: Vec<ReminderSyncEvent>,
    pub hlc: Hlc,
}

/// 剪贴板文本同步条目（供 Task 6 复用）
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ClipboardSyncItem {
    pub dedupe_key: String,
    pub kind: String,
    pub content: String,
    pub pinned: bool,
    pub created_at_ms: i64,
    pub hlc: Hlc,
}
