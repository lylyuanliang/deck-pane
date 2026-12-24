// 统一云同步分片信封（预留 E2EE 字段，一期固定明文 enc = "none" 并校验 SHA-256 完整性）
use crate::sync::types::Hlc;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde::Serialize;
use sha2::Digest;
use sha2::Sha256;
use std::fmt::Write as _;

/// 当前同步协议与信封结构版本
pub const SYNC_SCHEMA_VERSION: u32 = 1;

/// 一期明文信封加密标识（后续 E2EE 扩展可引入其他值）
pub const ENC_NONE: &str = "none";

/// 统一同步分片信封
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncEnvelope<T> {
    pub schema_version: u32,
    pub enc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kdf: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub salt_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonce_b64: Option<String>,
    pub hash: String,
    pub hlc: Hlc,
    pub updated_at: String,
    pub device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<T>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ciphertext_b64: Option<String>,
}

/// 计算字节切片的 SHA-256 摘要，返回 `"sha256:<小写十六进制>"` 格式
pub fn sha256_prefixed(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(7 + 64);
    out.push_str("sha256:");
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// 将明文载荷封装为 `enc = "none"` 的统一信封并写入 SHA-256 哈希
pub fn wrap_plain<T: Serialize + Clone>(
    payload: &T,
    hlc: Hlc,
    updated_at: String,
    device_id: String,
) -> Result<SyncEnvelope<T>, String> {
    let bytes = serde_json::to_vec(payload).map_err(|e| format!("序列化同步载荷失败: {e}"))?;
    let hash = sha256_prefixed(&bytes);
    Ok(SyncEnvelope {
        schema_version: SYNC_SCHEMA_VERSION,
        enc: ENC_NONE.to_string(),
        kdf: None,
        salt_b64: None,
        nonce_b64: None,
        hash,
        hlc,
        updated_at,
        device_id,
        payload: Some(payload.clone()),
        ciphertext_b64: None,
    })
}

/// 解包明文信封并校验版本、加密标识、载荷存在性与 SHA-256 哈希一致性
pub fn unwrap_plain<T: Serialize + DeserializeOwned>(env: &SyncEnvelope<T>) -> Result<T, String> {
    if env.schema_version != SYNC_SCHEMA_VERSION {
        return Err(format!(
            "不支持的同步信封版本: {}（当前支持 {SYNC_SCHEMA_VERSION}）",
            env.schema_version
        ));
    }
    if env.enc != ENC_NONE {
        return Err(format!("不支持的同步信封加密方式: {}", env.enc));
    }
    let Some(ref payload) = env.payload else {
        return Err("同步信封缺少 payload 字段".to_string());
    };
    let bytes = serde_json::to_vec(payload).map_err(|e| format!("序列化待校验载荷失败: {e}"))?;
    let actual_hash = sha256_prefixed(&bytes);
    if actual_hash != env.hash {
        return Err(format!(
            "同步信封完整性校验失败: 期望 {}, 实际 {actual_hash}",
            env.hash
        ));
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("反序列化同步载荷失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::types::apply_shared_settings;
    use crate::sync::types::extract_shared_settings;
    use crate::sync::types::SharedSettings;
    use crate::sync::types::SyncConfig;
    use serde_json::json;

    #[test]
    fn hlc_tick_observe_and_ordering() {
        let mut local = Hlc::new(1000, 0, "dev-a");
        // 同毫秒或时钟回拨时仅递增 counter
        local.tick(1000);
        assert_eq!(local.wall_ms, 1000);
        assert_eq!(local.counter, 1);

        local.tick(900);
        assert_eq!(local.wall_ms, 1000);
        assert_eq!(local.counter, 2);

        // 物理时钟前进时重置 counter
        local.tick(1200);
        assert_eq!(local.wall_ms, 1200);
        assert_eq!(local.counter, 0);

        // observe 远端更高 wall_ms
        let remote_future = Hlc::new(1500, 4, "dev-b");
        local.observe(&remote_future, 1300);
        assert_eq!(local.wall_ms, 1500);
        assert_eq!(local.counter, 5);
        assert_eq!(local.device_id, "dev-a");

        // observe 远端与本地同 wall_ms 时取最大 counter + 1
        let remote_same = Hlc::new(1500, 9, "dev-b");
        local.observe(&remote_same, 1400);
        assert_eq!(local.wall_ms, 1500);
        assert_eq!(local.counter, 10);

        // observe 时本地 wall_ms、远端 wall_ms 与 now_ms 相等
        let remote_equal = Hlc::new(1500, 3, "dev-c");
        local.observe(&remote_equal, 1500);
        assert_eq!(local.wall_ms, 1500);
        assert_eq!(local.counter, 11);

        // observe 时物理时钟领先全部逻辑时钟
        local.observe(&remote_equal, 2000);
        assert_eq!(local.wall_ms, 2000);
        assert_eq!(local.counter, 0);

        // 字典序：wall_ms -> counter -> device_id
        assert!(Hlc::new(100, 9, "z") < Hlc::new(101, 0, "a"));
        assert!(Hlc::new(100, 1, "z") < Hlc::new(100, 2, "a"));
        assert!(Hlc::new(100, 1, "a") < Hlc::new(100, 1, "b"));
    }

    #[test]
    fn sync_config_normalize_sanitizes_path_and_interval() {
        let mut cfg = SyncConfig {
            endpoint_url: "  https://dav.example.com  ".to_string(),
            remote_base_path: "deck/../secret\\v1/".to_string(),
            username: "  alice  ".to_string(),
            poll_interval_minutes: 7,
            ..SyncConfig::default()
        };
        cfg.normalize();
        assert_eq!(cfg.endpoint_url, "https://dav.example.com");
        assert_eq!(cfg.remote_base_path, "/deck/secret/v1");
        assert_eq!(cfg.username, "alice");
        assert_eq!(cfg.poll_interval_minutes, 0);

        cfg.remote_base_path = "/../..//".to_string();
        cfg.poll_interval_minutes = 30;
        cfg.normalize();
        assert_eq!(cfg.remote_base_path, "/deck-pane-sync/v1");
        assert_eq!(cfg.poll_interval_minutes, 30);
    }

    #[test]
    fn envelope_roundtrip_and_json_fields() {
        let payload = json!({ "title": "你好世界", "count": 42 });
        let hlc = Hlc::new(1_700_000_000_000, 3, "dev-1");
        let env = wrap_plain(
            &payload,
            hlc.clone(),
            "2026-12-24T06:00:00Z".to_string(),
            "dev-1".to_string(),
        )
        .expect("明文封装应成功");

        assert_eq!(env.schema_version, SYNC_SCHEMA_VERSION);
        assert_eq!(env.enc, ENC_NONE);
        assert!(env.hash.starts_with("sha256:"));
        assert_eq!(env.hash.len(), 7 + 64);
        assert!(env.ciphertext_b64.is_none());

        let raw = serde_json::to_string(&env).expect("信封应可序列化");
        let raw_val: serde_json::Value = serde_json::from_str(&raw).expect("JSON 应合法");
        assert!(raw_val.get("kdf").is_none());
        assert!(raw_val.get("ciphertextB64").is_none());

        let decoded: SyncEnvelope<serde_json::Value> =
            serde_json::from_str(&raw).expect("信封应可反序列化");
        let out = unwrap_plain(&decoded).expect("明文解包应成功");
        assert_eq!(out, payload);
        assert_eq!(decoded.hlc, hlc);
    }

    #[test]
    fn envelope_rejects_invalid_enc_version_missing_payload_and_tampered_hash() {
        let payload = json!({ "note": "secret-free" });
        let env = wrap_plain(
            &payload,
            Hlc::new(10, 0, "dev-1"),
            "2026-12-24T06:00:00Z".to_string(),
            "dev-1".to_string(),
        )
        .expect("封装应成功");

        // 非法加密方式
        let mut bad_enc = env.clone();
        bad_enc.enc = "aes-256-gcm".to_string();
        assert!(unwrap_plain(&bad_enc).is_err());

        // 非法 schema 版本
        let mut bad_ver = env.clone();
        bad_ver.schema_version = 99;
        assert!(unwrap_plain(&bad_ver).is_err());

        // 缺少 payload
        let mut missing_payload = env.clone();
        missing_payload.payload = None;
        assert!(unwrap_plain(&missing_payload).is_err());

        // 载荷被篡改导致哈希不匹配
        let mut tampered = env;
        tampered.payload = Some(json!({ "note": "tampered" }));
        assert!(unwrap_plain(&tampered).is_err());
    }

    #[test]
    fn shared_settings_whitelist_isolates_local_only_fields() {
        let source = json!({
            "fontFamily": "HarmonyOS Sans",
            "fontScale": 1.15,
            "singleClickOpen": true,
            "cardOpacity": 0.72,
            "dockEdge": "left",
            "drawerTrigger": "hotkey",
            "hoverDebounceMs": 200,
            "hideDelayMs": 450,
            "fullscreenQuiet": false,
            "reminders": {
                "defaultLeadMinutes": 10,
                "quietHours": { "enabled": true, "start": "23:00", "end": "07:00" },
                "defaultDelivery": "capsule",
                "migratedAt": "2026-01-01T00:00:00Z",
                "capsulePinned": true
            },
            "customDataDir": "D:/local-only",
            "autostart": true,
            "themeId": "dark-local",
            "hotkeys": { "toggle": "Alt+Q" },
            "privacy": { "enabled": true },
            "enabledPlugins": ["builtin.todo"],
            "ingressPort": 18080,
            "sync": { "enabled": true }
        });

        let shared = extract_shared_settings(&source);
        assert_eq!(shared.font_family.as_deref(), Some("HarmonyOS Sans"));
        assert_eq!(shared.font_scale, Some(1.15));
        assert_eq!(shared.single_click_open, Some(true));
        assert_eq!(shared.card_opacity, Some(0.72));
        assert_eq!(shared.dock_edge.as_deref(), Some("left"));
        assert_eq!(shared.drawer_trigger.as_deref(), Some("hotkey"));
        assert_eq!(shared.hover_debounce_ms, Some(200));
        assert_eq!(shared.hide_delay_ms, Some(450));
        assert_eq!(shared.fullscreen_quiet, Some(false));
        assert_eq!(shared.reminders_default_lead_minutes, Some(10));
        assert_eq!(
            shared.reminders_quiet_hours,
            Some(json!({ "enabled": true, "start": "23:00", "end": "07:00" }))
        );
        assert_eq!(
            shared.reminders_default_delivery.as_deref(),
            Some("capsule")
        );

        let mut local = json!({
            "fontFamily": "",
            "fontScale": 1.0,
            "customDataDir": "C:/keep-me",
            "autostart": false,
            "themeId": "adaptive-clear",
            "hotkeys": { "toggle": "Ctrl+Space" },
            "privacy": { "enabled": false },
            "enabledPlugins": ["builtin.themes"],
            "ingressPort": 19090,
            "sync": { "enabled": false },
            "reminders": {
                "migratedAt": "2026-02-02T00:00:00Z",
                "capsulePinned": false
            }
        });

        assert!(apply_shared_settings(&mut local, &shared));
        // 再次应用相同设置应返回 false（幂等无变更）
        assert!(!apply_shared_settings(&mut local, &shared));

        // 共享字段已更新
        assert_eq!(local["fontFamily"], json!("HarmonyOS Sans"));
        assert_eq!(local["fontScale"], json!(1.15));
        assert_eq!(local["singleClickOpen"], json!(true));
        assert_eq!(local["dockEdge"], json!("left"));
        assert_eq!(local["reminders"]["defaultLeadMinutes"], json!(10));
        assert_eq!(local["reminders"]["defaultDelivery"], json!("capsule"));
        assert_eq!(
            local["reminders"]["quietHours"],
            json!({ "enabled": true, "start": "23:00", "end": "07:00" })
        );

        // 本机专属字段完全保留
        assert_eq!(local["customDataDir"], json!("C:/keep-me"));
        assert_eq!(local["autostart"], json!(false));
        assert_eq!(local["themeId"], json!("adaptive-clear"));
        assert_eq!(local["hotkeys"], json!({ "toggle": "Ctrl+Space" }));
        assert_eq!(local["privacy"], json!({ "enabled": false }));
        assert_eq!(local["enabledPlugins"], json!(["builtin.themes"]));
        assert_eq!(local["ingressPort"], json!(19090));
        assert_eq!(local["sync"], json!({ "enabled": false }));
        assert_eq!(
            local["reminders"]["migratedAt"],
            json!("2026-02-02T00:00:00Z")
        );
        assert_eq!(local["reminders"]["capsulePinned"], json!(false));

        // 空 SharedSettings 不产生变更
        assert!(!apply_shared_settings(
            &mut local,
            &SharedSettings::default()
        ));
    }
}
