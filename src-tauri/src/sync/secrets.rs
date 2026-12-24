//! WebDAV 云同步凭据独立加密存储（基于 Windows DPAPI）
//!
//! 跨平台说明：
//! - 与 `VaultCard` 及 `core:vault` 隐私锁完全隔离，独立落盘于 `<data_root>/sync_secrets.enc`。
//! - Windows 平台复用 `crate::storage::vault::dpapi_protect` / `dpapi_unprotect`，
//!   由当前 Windows 用户凭据保护密文，磁盘文件不出现任何明文密码。
//! - 非 Windows 平台上 `dpapi_protect` / `dpapi_unprotect` 为直通占位实现，
//!   不提供系统级密钥加密保护。

use crate::storage::vault::dpapi_protect;
use crate::storage::vault::dpapi_unprotect;
use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;

/// WebDAV 密码独立持久化存储
pub struct SyncSecretsStore {
    path: PathBuf,
    io_lock: Mutex<()>,
}

impl SyncSecretsStore {
    /// 以指定文件路径创建凭据存储实例（运行时通常为 `state.paths.root.join("sync_secrets.enc")`）
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            io_lock: Mutex::new(()),
        }
    }

    /// 写入或更新 WebDAV 密码（拒绝空或纯空白密码，原子落盘）
    pub fn set_password(&self, password: &str) -> Result<(), String> {
        if password.trim().is_empty() {
            return Err("WebDAV 密码不能为空".to_string());
        }
        let _guard = self
            .io_lock
            .lock()
            .map_err(|_| "云同步凭据存储锁已损坏".to_string())?;
        write_secret(&self.path, password)
    }

    /// 读取 WebDAV 密码（文件不存在或为空时返回 `Ok(None)`）
    pub fn get_password(&self) -> Result<Option<String>, String> {
        let _guard = self
            .io_lock
            .lock()
            .map_err(|_| "云同步凭据存储锁已损坏".to_string())?;
        read_secret(&self.path)
    }

    /// 检查是否已保存非空 WebDAV 密码
    pub fn has_password(&self) -> bool {
        matches!(self.get_password(), Ok(Some(value)) if !value.trim().is_empty())
    }

    /// 清除已保存的 WebDAV 密码（文件不存在时幂等返回 `Ok(())`）
    pub fn clear(&self) -> Result<(), String> {
        let _guard = self
            .io_lock
            .lock()
            .map_err(|_| "云同步凭据存储锁已损坏".to_string())?;
        if !self.path.exists() {
            return Ok(());
        }
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("删除云同步凭据文件失败: {err}")),
        }
    }
}

impl fmt::Debug for SyncSecretsStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 严禁输出任何密码或密文内容，仅展示文件路径与配置状态
        let configured = match self.io_lock.try_lock() {
            Ok(_guard) => matches!(
                read_secret(&self.path),
                Ok(Some(value)) if !value.trim().is_empty()
            ),
            Err(_) => self.path.exists(),
        };
        f.debug_struct("SyncSecretsStore")
            .field("path", &self.path)
            .field("configured", &configured)
            .finish()
    }
}

/// 生成与目标文件同目录的临时文件名，避免跨分区 rename 失败
fn temp_path_for(target: &Path) -> PathBuf {
    let mut tmp = target.as_os_str().to_os_string();
    tmp.push(".tmp");
    PathBuf::from(tmp)
}

/// 从磁盘读取并解密密码；文件缺失或内容为空时返回 `Ok(None)`
fn read_secret(path: &Path) -> Result<Option<String>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let encrypted = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("读取云同步凭据文件失败: {err}")),
    };
    if encrypted.is_empty() {
        return Ok(None);
    }
    let plain = dpapi_unprotect(&encrypted)?;
    if plain.is_empty() {
        return Ok(None);
    }
    let password = String::from_utf8(plain)
        .map_err(|_| "解析云同步凭据数据失败: 非法 UTF-8 内容".to_string())?;
    Ok(Some(password))
}

/// 经 DPAPI 加密后写入同目录临时文件，并原子替换目标文件
fn write_secret(path: &Path, password: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("创建云同步凭据目录失败: {e}"))?;
        }
    }
    let encrypted = dpapi_protect(password.as_bytes())?;
    let tmp_path = temp_path_for(path);
    {
        let mut file =
            fs::File::create(&tmp_path).map_err(|e| format!("创建云同步凭据临时文件失败: {e}"))?;
        if let Err(err) = file.write_all(&encrypted) {
            drop(file);
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("写入云同步凭据临时文件失败: {err}"));
        }
        if let Err(err) = file.sync_all() {
            drop(file);
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("刷新云同步凭据临时文件失败: {err}"));
        }
    }
    fs::rename(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("原子替换云同步凭据文件失败: {e}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;
    use std::time::UNIX_EPOCH;

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let pid = std::process::id();
        let dir = std::env::temp_dir().join(format!("deckpane_sync_secrets_{label}_{pid}_{nanos}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_file_returns_none_and_clear_is_idempotent() {
        let dir = make_temp_dir("missing");
        let path = dir.join("sync_secrets.enc");
        let store = SyncSecretsStore::new(path.clone());

        assert_eq!(store.get_password().unwrap(), None);
        assert!(!store.has_password());
        store.clear().unwrap();

        fs::write(&path, []).unwrap();
        assert_eq!(store.get_password().unwrap(), None);
        assert!(!store.has_password());

        store.clear().unwrap();
        assert!(!path.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_reload_get_has_and_clear_roundtrip() {
        let dir = make_temp_dir("roundtrip");
        let path = dir.join("sync_secrets.enc");
        let sample_secret = "test-webdav-placeholder-alpha";
        let updated_secret = "  test-webdav-placeholder-beta  ";

        let store = SyncSecretsStore::new(path.clone());
        store.set_password(sample_secret).unwrap();

        let reloaded = SyncSecretsStore::new(path.clone());
        assert!(reloaded.has_password());
        assert_eq!(
            reloaded.get_password().unwrap().as_deref(),
            Some(sample_secret)
        );

        // 覆盖写入时保留非纯空白密码的原始首尾空格
        reloaded.set_password(updated_secret).unwrap();
        assert_eq!(
            reloaded.get_password().unwrap().as_deref(),
            Some(updated_secret)
        );

        // 清理后返回 None 且重复清理保持幂等
        reloaded.clear().unwrap();
        assert!(!reloaded.has_password());
        assert_eq!(reloaded.get_password().unwrap(), None);
        reloaded.clear().unwrap();
        assert!(!path.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_empty_or_whitespace_password() {
        let dir = make_temp_dir("blank");
        let path = dir.join("sync_secrets.enc");
        let store = SyncSecretsStore::new(path.clone());

        let empty_err = store.set_password("").unwrap_err();
        assert!(
            empty_err.contains("不能为空"),
            "错误提示不明确: {empty_err}"
        );
        let ws_err = store.set_password("   \t\r\n  ").unwrap_err();
        assert!(ws_err.contains("不能为空"), "错误提示不明确: {ws_err}");
        assert!(!store.has_password());
        assert!(!path.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn debug_output_hides_password_and_reports_configured_flag() {
        let dir = make_temp_dir("debug");
        let path = dir.join("sync_secrets.enc");
        let sample_secret = "test-webdav-placeholder-debug-secret";

        let store = SyncSecretsStore::new(path);
        let initial_debug = format!("{store:?}");
        assert!(initial_debug.contains("sync_secrets.enc"));
        assert!(initial_debug.contains("configured: false"));

        store.set_password(sample_secret).unwrap();
        let configured_debug = format!("{store:?}");
        assert!(!configured_debug.contains(sample_secret));
        assert!(configured_debug.contains("sync_secrets.enc"));
        assert!(configured_debug.contains("configured: true"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn persisted_file_does_not_contain_plaintext_password_on_windows() {
        let dir = make_temp_dir("ciphertext");
        let path = dir.join("sync_secrets.enc");
        let sample_secret = "test-webdav-placeholder-windows-dpapi";

        let store = SyncSecretsStore::new(path.clone());
        store.set_password(sample_secret).unwrap();

        let raw_bytes = fs::read(&path).unwrap();
        assert!(!raw_bytes.is_empty());
        let needle = sample_secret.as_bytes();
        let contains_plain = raw_bytes.windows(needle.len()).any(|w| w == needle);
        assert!(!contains_plain, "DPAPI 加密后的文件不应包含明文密码");

        let _ = fs::remove_dir_all(&dir);
    }
}
