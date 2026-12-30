// 动态默认同步清单计算器：汇总核心卡片、已安装插件与云端未知卡片类型
use crate::plugins::loader::LoadedPlugin;
use crate::sync::types::SyncChecklistItem;
use crate::sync::types::SyncManifest;
use std::collections::BTreeMap;
use std::collections::HashSet;

const REASON_CONTAINER_LOCAL_PATHS: &str = "常含本机软件与目录路径，默认不同步，可按需手动开启";
const REASON_NOTES_CONTENT: &str = "仅控制卡片实例；随笔正文由随笔开关控制";
const REASON_VAULT_EXCLUDED: &str = "高敏凭据卡片，一期暂不支持同步";
const REASON_FOLDER_MIRROR_DEPRECATED: &str = "已废弃卡片，仅保留历史兼容";
const REASON_PRIVACY_CARD: &str = "私密卡片，待端到端加密支持";
const REASON_LOCAL_ONLY: &str = "该卡片声明为仅本机使用";
const REASON_REMOTE_UNINSTALLED: &str = "本机尚未安装对应插件，仅暂存云端数据";

/// 构造清单项并按规则应用用户覆写（不可同步项始终强制关闭）
#[allow(clippy::too_many_arguments)]
fn build_item(
    type_id: impl Into<String>,
    title: impl Into<String>,
    origin: &str,
    installed: bool,
    unique: bool,
    syncable: bool,
    default_enabled: bool,
    reason: Option<&str>,
    overrides: &BTreeMap<String, bool>,
) -> SyncChecklistItem {
    let type_id = type_id.into();
    let (overridden, effective_enabled) = if !syncable {
        (false, false)
    } else if let Some(&override_val) = overrides.get(&type_id) {
        (true, override_val)
    } else {
        (false, default_enabled)
    };

    SyncChecklistItem {
        type_id,
        title: title.into(),
        origin: origin.to_string(),
        installed,
        unique,
        syncable,
        default_enabled,
        effective_enabled,
        overridden,
        reason: reason.map(ToOwned::to_owned),
    }
}

/// 计算卡片的规范唯一键（与前端 `uniqueCardKey` 规则严格一致）
pub fn canonical_card_key(kind: &str, plugin_type_id: Option<&str>) -> String {
    if let Some(id) = plugin_type_id.map(str::trim).filter(|s| !s.is_empty()) {
        return format!("plugin:{id}");
    }
    if kind == "mail" {
        return "plugin:mail".to_string();
    }
    format!("kind:{kind}")
}

/// 汇总动态默认同步清单并应用用户覆写规则
///
/// 纳入顺序与去重键为 `type_id`：
/// 1. 核心卡片（`origin = "core"`）
/// 2. 已安装插件声明的卡片（`origin = "builtin"` 或 `"plugin"`）
/// 3. 云端 `manifest` 中存在但本机未安装的卡片类型（`origin = "remote"`）
pub fn build_sync_checklist(
    plugins: &[LoadedPlugin],
    manifest: Option<&SyncManifest>,
    overrides: &BTreeMap<String, bool>,
) -> Vec<SyncChecklistItem> {
    let mut items = Vec::new();
    let mut seen = HashSet::new();

    // 1. 核心卡片
    let core_specs = [
        (
            "container",
            "通用容器",
            false,
            true,
            false,
            Some(REASON_CONTAINER_LOCAL_PATHS),
        ),
        (
            "notes",
            "随笔速记",
            false,
            true,
            true,
            Some(REASON_NOTES_CONTENT),
        ),
        (
            "vault",
            "密钥保险箱",
            true,
            false,
            false,
            Some(REASON_VAULT_EXCLUDED),
        ),
        (
            "folder_mirror",
            "文件夹镜像",
            false,
            false,
            false,
            Some(REASON_FOLDER_MIRROR_DEPRECATED),
        ),
    ];

    for (type_id, title, unique, syncable, default_enabled, reason) in core_specs {
        if seen.insert(type_id.to_string()) {
            items.push(build_item(
                type_id,
                title,
                "core",
                true,
                unique,
                syncable,
                default_enabled,
                reason,
                overrides,
            ));
        }
    }

    // 2. 已安装插件声明的卡片
    for plugin in plugins {
        let origin = if plugin.manifest.id.starts_with("builtin.") {
            "builtin"
        } else {
            "plugin"
        };
        for card_type in &plugin.manifest.contributes.card_types {
            if !seen.insert(card_type.type_id.clone()) {
                continue;
            }
            let (syncable, default_enabled, reason) =
                if card_type.privacy || card_type.type_id == "mail" {
                    (false, false, Some(REASON_PRIVACY_CARD))
                } else if card_type.sync.as_ref().and_then(|s| s.syncable) == Some(false) {
                    (false, false, Some(REASON_LOCAL_ONLY))
                } else {
                    let default_enabled = card_type
                        .sync
                        .as_ref()
                        .and_then(|s| s.default_enabled)
                        .unwrap_or(false);
                    (true, default_enabled, None)
                };

            items.push(build_item(
                card_type.type_id.clone(),
                card_type.title.clone(),
                origin,
                true,
                card_type.unique,
                syncable,
                default_enabled,
                reason,
                overrides,
            ));
        }
    }

    // 3. 云端清单中存在但本机未安装的卡片类型
    if let Some(remote_manifest) = manifest {
        for shard in remote_manifest.shards.values() {
            if shard.kind != "card" {
                continue;
            }
            let Some(card_type_id) = shard
                .card_type_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if !seen.insert(card_type_id.to_string()) {
                continue;
            }
            let (syncable, default_enabled, reason) = if card_type_id == "mail" {
                (false, false, Some(REASON_PRIVACY_CARD))
            } else {
                (true, true, Some(REASON_REMOTE_UNINSTALLED))
            };
            items.push(build_item(
                card_type_id,
                card_type_id,
                "remote",
                false,
                shard.unique.unwrap_or(false),
                syncable,
                default_enabled,
                reason,
                overrides,
            ));
        }
    }

    items
}

/// 查询指定卡片类型在当前同步清单中的生效启用状态（未知类型默认 false）
pub fn is_card_type_sync_enabled(type_id: &str, checklist: &[SyncChecklistItem]) -> bool {
    checklist
        .iter()
        .find(|item| item.type_id == type_id)
        .map(|item| item.effective_enabled)
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::manifest::CardSyncSpec;
    use crate::plugins::manifest::CardTypeContribution;
    use crate::plugins::manifest::PluginContributes;
    use crate::plugins::manifest::PluginManifest;
    use crate::plugins::manifest::SizeSpec;
    use crate::sync::types::ShardMeta;
    use std::collections::HashMap;

    fn make_card_type(
        type_id: &str,
        title: &str,
        privacy: bool,
        unique: bool,
        sync: Option<CardSyncSpec>,
    ) -> CardTypeContribution {
        CardTypeContribution {
            type_id: type_id.to_string(),
            title: title.to_string(),
            description: None,
            entry: String::new(),
            rendering: Some("native".to_string()),
            shell: None,
            hit_shape: None,
            drag_mode: None,
            drawer_behavior: None,
            resizable: None,
            privacy,
            default_size: SizeSpec {
                width: 300,
                height: 240,
            },
            config_schema: HashMap::new(),
            unique,
            bus_contract: None,
            sync,
            workspace_size: None,
        }
    }

    fn make_plugin(id: &str, card_types: Vec<CardTypeContribution>) -> LoadedPlugin {
        LoadedPlugin {
            manifest: PluginManifest {
                api_version: "1.0".to_string(),
                id: id.to_string(),
                name: id.to_string(),
                version: "1.0.0".to_string(),
                author: None,
                min_app_version: None,
                max_app_version: None,
                permissions: Vec::new(),
                contributes: PluginContributes {
                    card_types,
                    ..PluginContributes::default()
                },
            },
            plugin_dir: String::new(),
            themes: Vec::new(),
            orb: None,
            source: if id.starts_with("builtin.") {
                "builtin".to_string()
            } else {
                "user".to_string()
            },
            icon: None,
            screenshots: Vec::new(),
        }
    }

    fn make_bundled_like_plugins() -> Vec<LoadedPlugin> {
        vec![
            make_plugin(
                "builtin.mail",
                vec![make_card_type("mail", "邮箱聚合", true, true, None)],
            ),
            make_plugin(
                "builtin.todo",
                vec![
                    make_card_type(
                        "todo-list",
                        "待办清单",
                        false,
                        true,
                        Some(CardSyncSpec {
                            syncable: Some(true),
                            default_enabled: Some(true),
                        }),
                    ),
                    make_card_type(
                        "reminder-board",
                        "提醒 · 管理",
                        false,
                        true,
                        Some(CardSyncSpec {
                            syncable: Some(true),
                            default_enabled: Some(true),
                        }),
                    ),
                ],
            ),
            make_plugin(
                "builtin.desktop-organizer",
                vec![make_card_type(
                    "desktop-organizer",
                    "桌面整理收纳",
                    false,
                    true,
                    Some(CardSyncSpec {
                        syncable: Some(true),
                        default_enabled: Some(false),
                    }),
                )],
            ),
            make_plugin(
                "builtin.ai",
                vec![make_card_type(
                    "ai-assistant",
                    "AI 助手",
                    false,
                    true,
                    Some(CardSyncSpec {
                        syncable: Some(false),
                        default_enabled: Some(false),
                    }),
                )],
            ),
            make_plugin(
                "builtin.themes",
                vec![make_card_type(
                    "desktop-clock",
                    "雪镜圆形时钟",
                    false,
                    false,
                    Some(CardSyncSpec {
                        syncable: Some(false),
                        default_enabled: None,
                    }),
                )],
            ),
        ]
    }

    #[test]
    fn hard_excluded_cards_ignore_true_overrides() {
        let plugins = make_bundled_like_plugins();
        let mut overrides = BTreeMap::new();
        for id in [
            "vault",
            "mail",
            "folder_mirror",
            "desktop-clock",
            "ai-assistant",
        ] {
            overrides.insert(id.to_string(), true);
        }

        let checklist = build_sync_checklist(&plugins, None, &overrides);
        for id in [
            "vault",
            "mail",
            "folder_mirror",
            "desktop-clock",
            "ai-assistant",
        ] {
            let item = checklist
                .iter()
                .find(|entry| entry.type_id == id)
                .unwrap_or_else(|| panic!("清单应包含硬排除项 {id}"));
            assert!(!item.syncable, "{id} 应为不可同步");
            assert!(!item.default_enabled, "{id} 默认应为 false");
            assert!(!item.effective_enabled, "{id} 即使覆写 true 也应为 false");
            assert!(!item.overridden, "{id} 不可同步时 overridden 应为 false");
            assert!(
                !is_card_type_sync_enabled(id, &checklist),
                "{id} 查询 helper 应返回 false"
            );
        }
    }

    #[test]
    fn default_enabled_cards_are_checked_by_default() {
        let plugins = make_bundled_like_plugins();
        let checklist = build_sync_checklist(&plugins, None, &BTreeMap::new());

        for id in ["notes", "todo-list", "reminder-board"] {
            let item = checklist
                .iter()
                .find(|entry| entry.type_id == id)
                .unwrap_or_else(|| panic!("清单应包含默认启用项 {id}"));
            assert!(item.syncable, "{id} 应允许同步");
            assert!(item.default_enabled, "{id} 默认应勾选");
            assert!(item.effective_enabled, "{id} 无覆写时应生效");
            assert!(!item.overridden);
            assert!(is_card_type_sync_enabled(id, &checklist));
        }

        let container = checklist
            .iter()
            .find(|e| e.type_id == "container")
            .expect("清单应包含通用容器");
        assert!(container.syncable);
        assert!(!container.default_enabled);
        assert!(!container.effective_enabled);
        assert_eq!(
            container.reason.as_deref(),
            Some(REASON_CONTAINER_LOCAL_PATHS)
        );

        let notes = checklist.iter().find(|e| e.type_id == "notes").unwrap();
        assert_eq!(
            notes.reason.as_deref(),
            Some("仅控制卡片实例；随笔正文由随笔开关控制")
        );
    }

    #[test]
    fn desktop_organizer_is_syncable_but_unchecked_by_default() {
        let plugins = make_bundled_like_plugins();
        let checklist = build_sync_checklist(&plugins, None, &BTreeMap::new());

        let organizer = checklist
            .iter()
            .find(|entry| entry.type_id == "desktop-organizer")
            .expect("清单应包含 desktop-organizer");
        assert_eq!(organizer.origin, "builtin");
        assert!(organizer.installed);
        assert!(organizer.syncable);
        assert!(!organizer.default_enabled);
        assert!(!organizer.effective_enabled);
        assert!(!organizer.overridden);
    }

    #[test]
    fn third_party_plugin_without_sync_spec_defaults_off_and_respects_override() {
        let plugins = vec![make_plugin(
            "community.rss",
            vec![make_card_type(
                "rss-reader",
                "RSS 阅读器",
                false,
                false,
                None,
            )],
        )];

        let default_list = build_sync_checklist(&plugins, None, &BTreeMap::new());
        let rss_default = default_list
            .iter()
            .find(|entry| entry.type_id == "rss-reader")
            .expect("清单应包含 rss-reader");
        assert_eq!(rss_default.origin, "plugin");
        assert!(rss_default.installed);
        assert!(rss_default.syncable);
        assert!(!rss_default.default_enabled);
        assert!(!rss_default.effective_enabled);
        assert!(!rss_default.overridden);

        let mut overrides = BTreeMap::new();
        overrides.insert("rss-reader".to_string(), true);
        let overridden_list = build_sync_checklist(&plugins, None, &overrides);
        let rss_override = overridden_list
            .iter()
            .find(|entry| entry.type_id == "rss-reader")
            .expect("清单应包含 rss-reader");
        assert!(rss_override.effective_enabled);
        assert!(rss_override.overridden);
        assert!(is_card_type_sync_enabled("rss-reader", &overridden_list));
    }

    #[test]
    fn remote_unknown_card_types_appear_as_uninstalled() {
        let mut manifest = SyncManifest::default();
        manifest.shards.insert(
            "cards/remote-1".to_string(),
            ShardMeta {
                kind: "card".to_string(),
                card_type_id: Some("future-widget".to_string()),
                unique: Some(true),
                ..ShardMeta::default()
            },
        );
        // 重复 type_id 应去重
        manifest.shards.insert(
            "cards/remote-2".to_string(),
            ShardMeta {
                kind: "card".to_string(),
                card_type_id: Some("future-widget".to_string()),
                unique: Some(false),
                ..ShardMeta::default()
            },
        );
        // 远端出现 mail 时即便本机未加载插件也必须硬排除
        manifest.shards.insert(
            "cards/mail-remote".to_string(),
            ShardMeta {
                kind: "card".to_string(),
                card_type_id: Some("mail".to_string()),
                unique: Some(true),
                ..ShardMeta::default()
            },
        );
        // 非 card 分片不应进入清单
        manifest.shards.insert(
            "notes/n1".to_string(),
            ShardMeta {
                kind: "note".to_string(),
                card_type_id: Some("should-not-appear".to_string()),
                ..ShardMeta::default()
            },
        );

        let mut overrides = BTreeMap::new();
        overrides.insert("mail".to_string(), true);
        let checklist = build_sync_checklist(&[], Some(&manifest), &overrides);

        let matches: Vec<_> = checklist
            .iter()
            .filter(|entry| entry.type_id == "future-widget")
            .collect();
        assert_eq!(matches.len(), 1, "同一云端卡片类型不应重复");
        let item = matches[0];
        assert_eq!(item.origin, "remote");
        assert_eq!(item.title, "future-widget");
        assert!(!item.installed);
        assert!(item.unique);
        assert!(item.syncable);
        assert!(item.default_enabled);
        assert!(item.effective_enabled);
        assert_eq!(
            item.reason.as_deref(),
            Some("本机尚未安装对应插件，仅暂存云端数据")
        );

        let mail_item = checklist
            .iter()
            .find(|entry| entry.type_id == "mail")
            .expect("远端 mail 分片应按硬排除项展示");
        assert!(!mail_item.installed);
        assert!(!mail_item.syncable);
        assert!(!mail_item.effective_enabled);

        assert!(
            checklist
                .iter()
                .all(|entry| entry.type_id != "should-not-appear"),
            "非 card 分片不应进入卡片同步清单"
        );
        assert!(!is_card_type_sync_enabled("unknown-card", &checklist));
    }

    #[test]
    fn canonical_card_key_matches_frontend_rules() {
        assert_eq!(canonical_card_key("mail", None), "plugin:mail");
        assert_eq!(canonical_card_key("mail", Some("")), "plugin:mail");
        assert_eq!(canonical_card_key("mail", Some("mail")), "plugin:mail");
        assert_eq!(
            canonical_card_key("plugin", Some("todo-list")),
            "plugin:todo-list"
        );
        assert_eq!(
            canonical_card_key("container", Some("custom-card")),
            "plugin:custom-card"
        );
        assert_eq!(canonical_card_key("container", None), "kind:container");
        assert_eq!(canonical_card_key("notes", None), "kind:notes");
        assert_eq!(canonical_card_key("vault", None), "kind:vault");
    }

    #[test]
    fn bundled_plugin_manifests_declare_expected_sync_policies() {
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("src-tauri 应有父目录")
            .join("bundled-plugins");
        let plugins = crate::plugins::loader::scan_plugin_dirs(&[root]);
        let checklist = build_sync_checklist(&plugins, None, &BTreeMap::new());

        for id in ["notes", "todo-list", "reminder-board"] {
            assert!(
                is_card_type_sync_enabled(id, &checklist),
                "{id} 在真实 bundled-plugins 中应默认启用"
            );
        }
        let container = checklist
            .iter()
            .find(|e| e.type_id == "container")
            .expect("清单应包含通用容器");
        assert!(container.syncable);
        assert!(!container.default_enabled);
        let organizer = checklist
            .iter()
            .find(|e| e.type_id == "desktop-organizer")
            .expect("真实 bundled-plugins 应包含 desktop-organizer");
        assert!(organizer.syncable);
        assert!(!organizer.default_enabled);

        for id in [
            "vault",
            "mail",
            "folder_mirror",
            "ai-assistant",
            "desktop-clock",
        ] {
            let item = checklist
                .iter()
                .find(|e| e.type_id == id)
                .unwrap_or_else(|| panic!("真实 bundled-plugins 清单应包含 {id}"));
            assert!(!item.syncable, "{id} 应为不可同步");
            assert!(!item.effective_enabled, "{id} 应为未启用");
        }
    }
}
