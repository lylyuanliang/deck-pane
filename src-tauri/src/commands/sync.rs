// WebDAV 云同步 Tauri 命令：配置、凭据、连通性、状态、清单与手动同步
use super::*;
use crate::sync::checklist::build_sync_checklist;
use crate::sync::state::load_state;
use crate::sync::types::ShardMeta;
use crate::sync::types::SyncChecklistItem;
use crate::sync::types::SyncConfig;
use crate::sync::types::SyncManifest;
use crate::sync::types::SyncStatus;
use crate::sync::webdav::WebDavClient;

/// 读取本机 WebDAV 同步配置（绝不包含密码）
#[tauri::command]
pub fn sync_get_config(state: State<'_, AppState>) -> Result<SyncConfig, String> {
    let mut settings = load_settings_from_paths(&state.paths)?;
    settings.sync.normalize();
    Ok(settings.sync)
}

/// 保存 WebDAV 同步配置；password 为空或未传时保持现有已存密码不变
#[tauri::command]
pub fn sync_save_config(
    mut config: SyncConfig,
    password: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    config.normalize();
    let mut settings = load_settings_from_paths(&state.paths)?;
    settings.sync = config;
    save_settings_to_paths(&state.paths, &settings)?;
    if let Some(new_password) = password.filter(|value| !value.is_empty()) {
        state.sync.secrets().set_password(&new_password)?;
    }
    state.sync.mark_dirty();
    let _ = app.emit("state:settings-updated", &settings);
    let _ = app.emit("state:sync-updated", state.sync.status());
    Ok(())
}

/// 清除本机保存的 WebDAV 密码
#[tauri::command]
pub fn sync_clear_credentials(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.sync.secrets().clear()?;
    let _ = app.emit("state:sync-updated", state.sync.status());
    Ok(())
}

/// 校验 WebDAV 连通性与目录可写性（使用本次表单值，不落盘配置）
#[tauri::command]
pub async fn sync_test_connection(
    mut config: SyncConfig,
    password: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    config.normalize();
    if config.endpoint_url.trim().is_empty() {
        return Err("尚未配置 WebDAV 服务地址".to_string());
    }
    let resolved_password = match password.filter(|value| !value.is_empty()) {
        Some(value) => value,
        None => state.sync.secrets().get_password()?.unwrap_or_default(),
    };
    let client = WebDavClient::new(
        &config.endpoint_url,
        &config.remote_base_path,
        &config.username,
        &resolved_password,
    )
    .map_err(|err| err.to_string())?;
    client
        .test_connection()
        .await
        .map_err(|err| err.to_string())
}

/// 读取当前同步状态快照（含凭据配置标记与暂存卡片摘要）
#[tauri::command]
pub fn sync_get_status(state: State<'_, AppState>) -> SyncStatus {
    state.sync.status()
}

/// 手动立即执行一次同步
#[tauri::command]
pub async fn sync_run_now(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SyncStatus, String> {
    state.sync.run_sync_now(&app).await
}

/// 动态汇总同步卡片清单：核心卡 + 已安装插件 + 云端缺失插件暂存卡
#[tauri::command]
pub fn sync_get_checklist(state: State<'_, AppState>) -> Result<Vec<SyncChecklistItem>, String> {
    let plugins = state
        .plugins
        .lock()
        .map_err(|_| "插件状态锁已损坏".to_string())?
        .clone();
    let file_state = load_state(&state.paths).unwrap_or_default();
    let mut manifest = SyncManifest::default();
    for (key, card) in &file_state.staged_cards {
        manifest.shards.insert(
            key.clone(),
            ShardMeta {
                kind: "card".to_string(),
                card_type_id: Some(card.card_type_id.clone()),
                unique: Some(card.unique),
                ..ShardMeta::default()
            },
        );
    }
    let settings = load_settings_from_paths(&state.paths)?;
    Ok(build_sync_checklist(
        &plugins,
        Some(&manifest),
        &settings.sync.card_overrides,
    ))
}

/// 显式删除某张暂存云端卡片的数据（写入墓碑并影响全部同步设备）
#[tauri::command]
pub async fn sync_delete_remote_card(
    shard_key: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<SyncStatus, String> {
    state.sync.delete_remote_card(&app, &shard_key).await
}
