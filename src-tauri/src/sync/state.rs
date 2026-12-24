// 云同步本地状态文件、HLC 推进与稳定内容哈希工具
use crate::storage::paths::DataPaths;
use crate::sync::envelope::sha256_prefixed;
use crate::sync::types::Hlc;
use crate::sync::types::SyncStateFile;
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

/// 同步状态文件位于受保护的 config 目录内
pub const SYNC_STATE_FILE: &str = "sync_state.json";

pub fn state_path(paths: &DataPaths) -> PathBuf {
    paths.config_dir.join(SYNC_STATE_FILE)
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

pub fn rfc3339_from_ms(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn fresh_device_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seed = format!("{}-{nanos}", std::process::id());
    let digest = sha256_prefixed(seed.as_bytes());
    format!("dev_{}", &digest[7..23])
}

/// 在首次同步或旧状态文件缺少设备标识时补齐稳定的本机 ID
pub fn ensure_device_identity(state: &mut SyncStateFile) {
    if state.device_id.trim().is_empty() {
        state.device_id = fresh_device_id();
    }
    if state.device_name.trim().is_empty() {
        state.device_name = std::env::var("COMPUTERNAME")
            .ok()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| "Deck Pane".to_string());
    }
    if state.hlc.device_id.trim().is_empty() {
        state.hlc.device_id = state.device_id.clone();
    }
}

/// 读取同步状态文件；文件缺失时返回默认空状态
pub fn load_state(paths: &DataPaths) -> Result<SyncStateFile, String> {
    let path = state_path(paths);
    if !path.exists() {
        let mut state = SyncStateFile::default();
        ensure_device_identity(&mut state);
        return Ok(state);
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取同步状态失败: {e}"))?;
    let mut state: SyncStateFile =
        serde_json::from_str(&raw).map_err(|e| format!("解析同步状态失败: {e}"))?;
    ensure_device_identity(&mut state);
    Ok(state)
}

/// 原子落盘同步状态文件
pub fn save_state(paths: &DataPaths, state: &SyncStateFile) -> Result<(), String> {
    let encoded = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    atomic_write_bytes(&state_path(paths), &encoded)
}

/// 本地产生一个新事件，返回推进后的 HLC
pub fn next_hlc(state: &mut SyncStateFile) -> Hlc {
    ensure_device_identity(state);
    state.hlc.device_id = state.device_id.clone();
    state.hlc.tick(now_ms());
    state.hlc.clone()
}

/// 先写同目录临时文件并同步落盘，再原子替换目标文件
pub fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let tmp = path.with_extension("sync.tmp");
    {
        let mut file = fs::File::create(&tmp).map_err(|e| format!("创建临时文件失败: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("写入临时文件失败: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("刷新临时文件失败: {e}"))?;
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("原子替换文件失败: {e}")
    })
}

/// 递归剥离 `_sync*` 内部元数据，使卡片内容哈希不受 HLC 标记增删影响
fn strip_sync_metadata(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (key, child) in map {
                if key.starts_with("_sync") {
                    continue;
                }
                out.insert(key.clone(), strip_sync_metadata(child));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(strip_sync_metadata).collect()),
        other => other.clone(),
    }
}

/// 计算卡片内容稳定哈希（忽略 `_syncHlc` / `_syncTitleHlc` / `_syncDeviceId` 等内部字段）
pub fn stable_value_hash(value: &Value) -> String {
    let cleaned = strip_sync_metadata(value);
    let bytes = serde_json::to_vec(&cleaned).unwrap_or_default();
    sha256_prefixed(&bytes)
}

/// 对任意可序列化载荷计算稳定哈希（字段顺序遵循结构体定义）
pub fn stable_hash<T: Serialize>(value: &T) -> Result<String, String> {
    let bytes = serde_json::to_vec(value).map_err(|e| format!("计算同步内容哈希失败: {e}"))?;
    Ok(sha256_prefixed(&bytes))
}
