// WebDAV 云同步引擎公开入口：状态、互斥、调度、落盘提交与显式远端删除
use crate::commands::load_settings_from_paths;
use crate::commands::save_cards_to_paths;
use crate::commands::save_settings_to_paths;
use crate::commands::AppState;
use crate::storage::paths::DataPaths;
use crate::sync::engine_round::fetch_tombstones;
use crate::sync::engine_util::encode_json_upload;
use crate::sync::engine_util::pending_except;
use crate::sync::engine_util::PreparedSync;
use crate::sync::engine_util::StepError;
use crate::sync::local;
use crate::sync::secrets::SyncSecretsStore;
use crate::sync::state::ensure_device_identity;
use crate::sync::state::load_state;
use crate::sync::state::next_hlc;
use crate::sync::state::now_ms;
use crate::sync::state::now_rfc3339;
use crate::sync::state::rfc3339_from_ms;
use crate::sync::state::save_state;
use crate::sync::types::SyncManifest;
use crate::sync::types::SyncStatus;
use crate::sync::types::TombstoneEntry;
use crate::sync::webdav::sanitize_error_message;
use crate::sync::webdav::WebDavClient;
use crate::sync::webdav::WebDavError;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicI64;
use std::sync::atomic::AtomicU32;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;
use tauri::AppHandle;
use tauri::Emitter;
use tauri::Manager;

const STARTUP_DELAY_SECS: u64 = 8;
const DEBOUNCE_SECS: u64 = 5;
const BACKOFF_SECONDS: &[i64] = &[30, 120, 600, 1800];
pub(super) const MS_PER_DAY: i64 = 86_400_000;
const MAX_CONFLICT_RETRIES: usize = 3;

/// 应用内共享的云同步引擎
pub struct SyncEngine {
    pub(super) paths: DataPaths,
    secrets: SyncSecretsStore,
    status: Mutex<SyncStatus>,
    run_lock: tokio::sync::Mutex<()>,
    notify: tokio::sync::Notify,
    dirty: AtomicBool,
    backoff_step: AtomicU32,
    last_poll_at_ms: AtomicI64,
    pub(super) state_lock: Mutex<()>,
}

impl SyncEngine {
    pub fn new(paths: DataPaths) -> Self {
        let secrets = SyncSecretsStore::new(paths.root.join("sync_secrets.enc"));
        Self {
            paths,
            secrets,
            status: Mutex::new(SyncStatus::default()),
            run_lock: tokio::sync::Mutex::new(()),
            notify: tokio::sync::Notify::new(),
            dirty: AtomicBool::new(false),
            backoff_step: AtomicU32::new(0),
            last_poll_at_ms: AtomicI64::new(now_ms()),
            state_lock: Mutex::new(()),
        }
    }

    pub fn paths(&self) -> &DataPaths {
        &self.paths
    }

    pub fn secrets(&self) -> &SyncSecretsStore {
        &self.secrets
    }

    /// 返回面向前端的实时同步状态，并补齐凭据标记与暂存卡片摘要
    pub fn status(&self) -> SyncStatus {
        let mut snapshot = self
            .status
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        snapshot.password_configured = self.secrets.has_password();
        if let Ok(file_state) = load_state(&self.paths) {
            snapshot.staged_cards = file_state.staged_cards.values().cloned().collect();
            snapshot.staged_card_count = snapshot.staged_cards.len();
        }
        if let Ok(settings) = load_settings_from_paths(&self.paths) {
            if !settings.sync.enabled {
                snapshot.state = "disabled".to_string();
                snapshot.next_retry_at = None;
            } else if snapshot.state == "disabled" {
                snapshot.state = "idle".to_string();
            }
        }
        snapshot
    }

    /// 本地已勾选域发生修改后标记脏状态，由后台防抖任务合并触发
    pub fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::Release);
        self.notify.notify_one();
    }

    /// 显式记录剪贴板删除墓碑；本地配额淘汰不会调用该方法
    pub fn record_clipboard_deletion_keys(&self, keys: &[String]) {
        if keys.is_empty() {
            return;
        }
        let Ok(_guard) = self.state_lock.lock() else {
            return;
        };
        let Ok(mut state) = load_state(&self.paths) else {
            return;
        };
        let deleted_at = now_rfc3339();
        for key in keys {
            let hlc = next_hlc(&mut state);
            state.pending_tombstones.clipboard.insert(
                key.clone(),
                TombstoneEntry {
                    key: key.clone(),
                    hlc,
                    deleted_at: deleted_at.clone(),
                },
            );
        }
        let _ = save_state(&self.paths, &state);
        self.mark_dirty();
    }

    fn emit_status(&self, app: Option<&AppHandle>) {
        if let Some(app) = app {
            let _ = app.emit("state:sync-updated", self.status());
        }
    }

    fn fail_sync(&self, app: Option<&AppHandle>, raw: String, password: Option<&str>) -> String {
        let message = sanitize_error_message(&raw, password.unwrap_or(""));
        let prev = self.backoff_step.fetch_add(1, Ordering::AcqRel) as usize;
        let delay_secs = BACKOFF_SECONDS[prev.min(BACKOFF_SECONDS.len() - 1)];
        let next_retry = rfc3339_from_ms(now_ms().saturating_add(delay_secs * 1000));
        if let Ok(mut guard) = self.status.lock() {
            guard.state = "error".to_string();
            guard.last_error = Some(message.clone());
            guard.next_retry_at = Some(next_retry);
        }
        self.emit_status(app);
        message
    }

    /// 手动立即同步（忽略防抖与失败退避）
    pub async fn run_sync_now(&self, app: &AppHandle) -> Result<SyncStatus, String> {
        let state = app.state::<AppState>();
        self.run_with_state(&state, Some(app)).await
    }

    /// 核心同步入口；测试可直接传入临时 AppState 而不需要真实窗口
    pub async fn run_with_state(
        &self,
        state: &AppState,
        app: Option<&AppHandle>,
    ) -> Result<SyncStatus, String> {
        let Ok(_run_guard) = self.run_lock.try_lock() else {
            self.dirty.store(true, Ordering::Release);
            self.notify.notify_one();
            return Ok(self.status());
        };
        let cfg = match load_settings_from_paths(&state.paths) {
            Ok(settings) => settings.sync,
            Err(err) => return Err(self.fail_sync(app, err, None)),
        };
        if !cfg.enabled {
            if let Ok(mut guard) = self.status.lock() {
                guard.state = "disabled".to_string();
                guard.last_error = None;
                guard.next_retry_at = None;
            }
            self.emit_status(app);
            return Ok(self.status());
        }
        if let Ok(mut guard) = self.status.lock() {
            guard.state = "syncing".to_string();
            guard.last_error = None;
            guard.pulled_count = 0;
            guard.pushed_count = 0;
            guard.conflict_count = 0;
            guard.skipped_oversize_count = 0;
            guard.next_retry_at = None;
        }
        self.emit_status(app);
        if cfg.endpoint_url.trim().is_empty() {
            return Err(self.fail_sync(app, "尚未配置 WebDAV 服务地址".to_string(), None));
        }
        let password = match self.secrets.get_password() {
            Ok(value) => value,
            Err(err) => return Err(self.fail_sync(app, err, None)),
        };
        let has_username = !cfg.username.trim().is_empty();
        let has_password = password
            .as_deref()
            .map(str::trim)
            .is_some_and(|value| !value.is_empty());
        if has_username && !has_password {
            return Err(self.fail_sync(app, "尚未配置 WebDAV 应用密码".to_string(), None));
        }
        let client = match WebDavClient::new(
            &cfg.endpoint_url,
            &cfg.remote_base_path,
            &cfg.username,
            password.as_deref().unwrap_or(""),
        ) {
            Ok(client) => client,
            Err(err) => return Err(self.fail_sync(app, err.to_string(), password.as_deref())),
        };
        let mut attempt = 0usize;
        loop {
            match self.execute_round(state, &client, &cfg).await {
                Ok(plan) => {
                    if let Err(err) = self.commit_plan(state, app, plan) {
                        return Err(self.fail_sync(app, err, password.as_deref()));
                    }
                    self.backoff_step.store(0, Ordering::Release);
                    return Ok(self.status());
                }
                Err(StepError::Conflict) if attempt < MAX_CONFLICT_RETRIES => {
                    attempt += 1;
                }
                Err(StepError::Conflict) => {
                    return Err(self.fail_sync(
                        app,
                        "远端同步清单连续冲突，已重试 3 次".to_string(),
                        password.as_deref(),
                    ));
                }
                Err(StepError::Fatal(err)) => {
                    return Err(self.fail_sync(app, err, password.as_deref()));
                }
            }
        }
    }

    fn commit_plan(
        &self,
        state: &AppState,
        app: Option<&AppHandle>,
        mut plan: PreparedSync,
    ) -> Result<(), String> {
        if let Some(cards) = plan.changes.cards.clone() {
            save_cards_to_paths(&state.paths, &cards)?;
            state.cards_rev.fetch_add(1, Ordering::Relaxed);
            if let Some(app) = app {
                let _ = app.emit("state:cards-updated", &cards);
            }
        }
        if let Some(settings) = plan.changes.settings.clone() {
            save_settings_to_paths(&state.paths, &settings)?;
            if let Some(app) = app {
                let _ = app.emit("state:settings-updated", &settings);
            }
        }
        if !plan.changes.note_writes.is_empty() || !plan.changes.note_deletes.is_empty() {
            let guard = state
                .notes
                .lock()
                .map_err(|_| "随笔存储锁已损坏".to_string())?;
            for (id, content) in &plan.changes.note_writes {
                guard.import_markdown(id, content)?;
            }
            for id in &plan.changes.note_deletes {
                let _ = guard.delete_note(id)?;
            }
            drop(guard);
            if let Some(app) = app {
                let _ = app.emit("state:notes-updated", ());
            }
        }
        if let Some(reminders) = plan.changes.reminders.clone() {
            local::apply_reminders_sync(&state.paths.db_file, &reminders, &plan.card_unique_keys)?;
            if let Some(app) = app {
                let _ = app.emit("state:reminders-updated", ());
            }
        }
        if let Some(items) = plan.changes.clipboard.clone() {
            let guard = state
                .clipboard
                .lock()
                .map_err(|_| "剪贴板存储锁已损坏".to_string())?;
            local::apply_clipboard_sync(&guard, &items)?;
            drop(guard);
            if let Some(app) = app {
                let _ = app.emit("state:clipboard-updated", ());
            }
        }
        {
            let _guard = self
                .state_lock
                .lock()
                .map_err(|_| "同步状态锁已损坏".to_string())?;
            if let Ok(latest) = load_state(&self.paths) {
                plan.next_state.pending_tombstones =
                    pending_except(&latest.pending_tombstones, &plan.uploaded_pending);
            }
            save_state(&self.paths, &plan.next_state)?;
        }
        if let Ok(mut guard) = self.status.lock() {
            guard.state = "ok".to_string();
            guard.last_sync_at = Some(now_rfc3339());
            guard.last_error = None;
            guard.pulled_count = plan.pulled_count;
            guard.pushed_count = plan.pushed_count;
            guard.conflict_count = plan.conflict_count;
            guard.skipped_oversize_count = plan.skipped_oversize;
            guard.next_retry_at = None;
            guard.staged_card_count = plan.next_state.staged_cards.len();
            guard.staged_cards = plan.next_state.staged_cards.values().cloned().collect();
            guard.password_configured = self.secrets.has_password();
        }
        self.emit_status(app);
        Ok(())
    }

    /// 启用后启动后台防抖、启动延迟与轮询调度
    pub fn start_background(self: &Arc<Self>, app: AppHandle) {
        let engine = Arc::clone(self);
        let debounce_app = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                while !engine.dirty.load(Ordering::Acquire) {
                    engine.notify.notified().await;
                }
                tokio::time::sleep(Duration::from_secs(DEBOUNCE_SECS)).await;
                if engine.dirty.swap(false, Ordering::AcqRel) {
                    engine.run_background_once(&debounce_app).await;
                }
            }
        });
        let startup_engine = Arc::clone(self);
        let startup_app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(STARTUP_DELAY_SECS)).await;
            startup_engine.run_background_once(&startup_app).await;
        });
        let poll_engine = Arc::clone(self);
        let poll_app = app;
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let Ok(settings) = load_settings_from_paths(&poll_engine.paths) else {
                    continue;
                };
                let cfg = &settings.sync;
                if !cfg.enabled || cfg.poll_interval_minutes == 0 {
                    continue;
                }
                let interval_ms = cfg.poll_interval_minutes as i64 * 60_000;
                let now = now_ms();
                let prev = poll_engine.last_poll_at_ms.load(Ordering::Acquire);
                if now.saturating_sub(prev) >= interval_ms {
                    poll_engine.last_poll_at_ms.store(now, Ordering::Release);
                    poll_engine.run_background_once(&poll_app).await;
                }
            }
        });
    }

    async fn run_background_once(&self, app: &AppHandle) {
        let Ok(settings) = load_settings_from_paths(&self.paths) else {
            return;
        };
        if !settings.sync.enabled {
            return;
        }
        let next_retry = self.status().next_retry_at.and_then(|text| {
            chrono::DateTime::parse_from_rfc3339(&text)
                .ok()
                .map(|dt| dt.timestamp_millis())
        });
        if next_retry.is_some_and(|ms| ms > now_ms()) {
            return;
        }
        let _ = self.run_sync_now(app).await;
    }

    /// 显式删除某张云端卡片分片（写入墓碑并重建 manifest，避免被其他设备复活）
    pub async fn delete_remote_card(
        &self,
        app: &AppHandle,
        shard_key: &str,
    ) -> Result<SyncStatus, String> {
        if !shard_key.starts_with("cards/") {
            return Err("仅允许删除云端卡片分片".to_string());
        }
        let state = app.state::<AppState>();
        let _run_guard = self
            .run_lock
            .try_lock()
            .map_err(|_| "同步任务正在进行中，请稍后再试".to_string())?;
        let cfg = load_settings_from_paths(&state.paths)?.sync;
        let password = self.secrets.get_password()?.unwrap_or_default();
        let client = WebDavClient::new(
            &cfg.endpoint_url,
            &cfg.remote_base_path,
            &cfg.username,
            &password,
        )
        .map_err(|e| e.to_string())?;
        let mut attempt = 0usize;
        loop {
            let fetched = client
                .get_bytes("manifest.json")
                .await
                .map_err(|e| e.to_string())?;
            let Some((bytes, etag)) = fetched else {
                return Err("远端尚无同步数据".to_string());
            };
            let mut manifest: SyncManifest =
                serde_json::from_slice(&bytes).map_err(|e| format!("解析远端同步清单失败: {e}"))?;
            if !manifest.shards.contains_key(shard_key) {
                let mut next_state = load_state(&self.paths)?;
                next_state.staged_cards.remove(shard_key);
                next_state.local_base_hashes.remove(shard_key);
                save_state(&self.paths, &next_state)?;
                self.emit_status(Some(app));
                return Ok(self.status());
            }
            let mut tombstones = fetch_tombstones(&client, &manifest).await?;
            let mut next_state = load_state(&self.paths)?;
            ensure_device_identity(&mut next_state);
            let hlc = next_hlc(&mut next_state);
            tombstones.cards.insert(
                shard_key.to_string(),
                TombstoneEntry {
                    key: shard_key.to_string(),
                    hlc,
                    deleted_at: now_rfc3339(),
                },
            );
            let (tb_bytes, tb_meta) = encode_json_upload(
                &tombstones,
                "tombstones",
                None,
                &mut next_state,
                &now_rfc3339(),
                None,
                None,
            )?;
            client
                .put_bytes("tombstones.json", &tb_bytes, "application/json", None)
                .await
                .map_err(|e| e.to_string())?;
            manifest.shards.remove(shard_key);
            manifest
                .shards
                .insert("tombstones.json".to_string(), tb_meta.clone());
            manifest.revision = manifest.revision.saturating_add(1);
            manifest.hlc = next_hlc(&mut next_state);
            manifest.updated_at = now_rfc3339();
            let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
            if etag.is_none() {
                let check = client
                    .get_bytes("manifest.json")
                    .await
                    .map_err(|e| e.to_string())?;
                let Some((check_bytes, _)) = check else {
                    if attempt < MAX_CONFLICT_RETRIES {
                        attempt += 1;
                        continue;
                    }
                    return Err("远端同步清单连续冲突".to_string());
                };
                let check_manifest: SyncManifest =
                    serde_json::from_slice(&check_bytes).map_err(|e| e.to_string())?;
                if check_manifest.revision.saturating_add(1) != manifest.revision {
                    if attempt < MAX_CONFLICT_RETRIES {
                        attempt += 1;
                        continue;
                    }
                    return Err("远端同步清单连续冲突".to_string());
                }
            }
            match client
                .put_bytes(
                    "manifest.json",
                    &manifest_bytes,
                    "application/json",
                    etag.as_deref(),
                )
                .await
            {
                Ok(_) => {
                    next_state.shard_hashes = manifest
                        .shards
                        .iter()
                        .map(|(key, meta)| (key.clone(), meta.hash.clone()))
                        .collect();
                    next_state.local_base_hashes.remove(shard_key);
                    next_state.staged_cards.remove(shard_key);
                    save_state(&self.paths, &next_state)?;
                    let _ = client.delete(shard_key).await;
                    self.emit_status(Some(app));
                    return Ok(self.status());
                }
                Err(WebDavError::PreconditionFailed(_)) if attempt < MAX_CONFLICT_RETRIES => {
                    attempt += 1;
                }
                Err(err) => return Err(err.to_string()),
            }
        }
    }
}

#[cfg(test)]
#[path = "engine_tests.rs"]
mod tests;
