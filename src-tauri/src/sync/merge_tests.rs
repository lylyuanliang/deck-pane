// 纯函数合并引擎单元测试
use super::*;
use crate::sync::envelope::sha256_prefixed;
use crate::sync::types::Hlc;
use crate::sync::types::ReminderSyncEvent;
use crate::sync::types::TombstoneEntry;
use serde_json::json;

fn tomb(key: &str, wall_ms: i64, counter: u32, device_id: &str) -> TombstoneEntry {
    TombstoneEntry {
        key: key.to_string(),
        hlc: Hlc::new(wall_ms, counter, device_id),
        deleted_at: "2026-12-24T00:00:00Z".to_string(),
    }
}

fn clip(
    kind: &str,
    content: &str,
    pinned: bool,
    created_at_ms: i64,
    wall_ms: i64,
    dev: &str,
) -> ClipboardSyncItem {
    ClipboardSyncItem {
        dedupe_key: String::new(),
        kind: kind.to_string(),
        content: content.to_string(),
        pinned,
        created_at_ms,
        hlc: Hlc::new(wall_ms, 0, dev),
    }
}

fn reminder(
    card_id: &str,
    unique_key: Option<&str>,
    entry_id: &str,
    title: &str,
    wall_ms: i64,
    dev: &str,
    events: Vec<ReminderSyncEvent>,
) -> ReminderSyncRecord {
    ReminderSyncRecord {
        producer_card_id: card_id.to_string(),
        producer_card_unique_key: unique_key.map(ToOwned::to_owned),
        source_entry_id: entry_id.to_string(),
        title: title.to_string(),
        state: "active".to_string(),
        events,
        hlc: Hlc::new(wall_ms, 0, dev),
        ..ReminderSyncRecord::default()
    }
}

#[test]
fn strip_layout_fields_removes_all_local_only_keys() {
    let card = json!({
        "id": "card-1",
        "title": "常用工具",
        "desktopLayout": { "x": 10, "y": 20 },
        "desktopLayoutsByViewport": { "1920x1080": { "x": 10 } },
        "hidden": true,
        "collapsed": true,
        "hiddenInDrawer": false,
        "drawerOrder": 3,
        "customUnknownField": { "keep": true }
    });

    let stripped = strip_local_layout_fields(&card);
    for key in CARD_LAYOUT_LOCAL_FIELDS {
        assert!(stripped.get(*key).is_none(), "应剥离本机字段 {key}");
    }
    assert_eq!(stripped["id"], json!("card-1"));
    assert_eq!(stripped["title"], json!("常用工具"));
    assert_eq!(stripped["customUnknownField"], json!({ "keep": true }));
}

#[test]
fn merge_unique_card_preserves_local_id_layout_and_unknown_fields() {
    let local = json!({
        "id": "local-unique-id",
        "kind": "plugin",
        "pluginTypeId": "builtin.todo",
        "title": "本地待办",
        "_syncTitleHlc": { "wallMs": 1000, "counter": 0, "deviceId": "dev-a" },
        "desktopLayout": { "x": 120, "y": 80 },
        "desktopLayoutsByViewport": { "2560x1440": { "x": 200 } },
        "hidden": true,
        "collapsed": true,
        "hiddenInDrawer": true,
        "drawerOrder": 5,
        "localOnlyTop": "keep-local",
        "pluginConfig": {
            "localOnlyCfg": 42,
            "nested": { "onlyLocal": true },
            "todos": [
                {
                    "id": "t-1",
                    "text": "本地旧文案",
                    "localMeta": "keep-me",
                    "_syncHlc": { "wallMs": 1000, "counter": 0, "deviceId": "dev-a" }
                },
                {
                    "id": "t-2",
                    "text": "本地新增待办",
                    "_syncHlc": { "wallMs": 1500, "counter": 0, "deviceId": "dev-a" }
                }
            ]
        }
    });
    let remote = json!({
        "id": "remote-unique-id",
        "kind": "plugin",
        "pluginTypeId": "builtin.todo",
        "title": "远端待办",
        "_syncTitleHlc": { "wallMs": 2000, "counter": 0, "deviceId": "dev-b" },
        "desktopLayout": { "x": 999, "y": 999 },
        "hidden": false,
        "drawerOrder": 0,
        "remoteOnlyTop": "keep-remote",
        "pluginConfig": {
            "remoteOnlyCfg": "abc",
            "nested": { "onlyRemote": "yes" },
            "todos": [
                {
                    "id": "t-1",
                    "text": "远端新文案",
                    "remoteMeta": "from-b",
                    "_syncHlc": { "wallMs": 2000, "counter": 0, "deviceId": "dev-b" }
                },
                {
                    "id": "t-3",
                    "text": "远端新增待办",
                    "_syncHlc": { "wallMs": 1800, "counter": 0, "deviceId": "dev-b" }
                }
            ]
        }
    });

    let (merged, changed) =
        merge_card_payload(Some(&local), &remote, &TombstoneSet::default(), true);
    assert!(changed);
    assert_eq!(merged["id"], json!("local-unique-id"));
    assert_eq!(merged["desktopLayout"], json!({ "x": 120, "y": 80 }));
    assert_eq!(
        merged["desktopLayoutsByViewport"],
        json!({ "2560x1440": { "x": 200 } })
    );
    assert_eq!(merged["hidden"], json!(true));
    assert_eq!(merged["collapsed"], json!(true));
    assert_eq!(merged["hiddenInDrawer"], json!(true));
    assert_eq!(merged["drawerOrder"], json!(5));
    assert_eq!(merged["title"], json!("远端待办"));
    assert_eq!(merged["localOnlyTop"], json!("keep-local"));
    assert_eq!(merged["remoteOnlyTop"], json!("keep-remote"));
    assert_eq!(merged["pluginConfig"]["localOnlyCfg"], json!(42));
    assert_eq!(merged["pluginConfig"]["remoteOnlyCfg"], json!("abc"));
    assert_eq!(
        merged["pluginConfig"]["nested"],
        json!({ "onlyLocal": true, "onlyRemote": "yes" })
    );
    let todos = merged["pluginConfig"]["todos"]
        .as_array()
        .expect("todos 应为数组");
    assert_eq!(todos.len(), 3);
    let t1 = todos.iter().find(|v| v["id"] == "t-1").expect("应包含 t-1");
    assert_eq!(t1["text"], json!("远端新文案"));
    assert_eq!(t1["localMeta"], json!("keep-me"));
    assert_eq!(t1["remoteMeta"], json!("from-b"));
    assert!(todos.iter().any(|v| v["id"] == "t-2"));
    assert!(todos.iter().any(|v| v["id"] == "t-3"));
}

#[test]
fn merge_non_unique_card_items_union_tombstone_and_resurrection() {
    let local = json!({
        "id": "container-1",
        "kind": "container",
        "title": "聊天工具",
        "desktopLayout": { "x": 50, "y": 50 },
        "hidden": false,
        "items": [
            { "id": "wechat", "name": "微信", "updatedAt": "2026-12-24T01:00:00Z" },
            { "id": "deleted-old", "name": "旧项目", "updatedAt": "2026-12-24T01:00:00Z" },
            { "id": "resurrected", "name": "复活项目", "updatedAt": "2026-12-24T05:00:00Z" }
        ]
    });
    let remote = json!({
        "id": "container-1",
        "kind": "container",
        "title": "聊天工具",
        "desktopLayout": { "x": 800, "y": 600 },
        "hidden": true,
        "items": [
            { "id": "dingtalk", "name": "钉钉", "updatedAt": "2026-12-24T02:00:00Z" },
            { "id": "deleted-old", "name": "旧项目", "updatedAt": "2026-12-24T01:00:00Z" }
        ]
    });

    let mut tombstones = TombstoneSet::default();
    let delete_ms = chrono::DateTime::parse_from_rfc3339("2026-12-24T03:00:00Z")
        .expect("RFC3339 时间戳应合法")
        .timestamp_millis();
    tombstones.items.insert(
        "deleted-old".to_string(),
        tomb("deleted-old", delete_ms, 0, "dev-b"),
    );
    tombstones.items.insert(
        "resurrected".to_string(),
        tomb("resurrected", delete_ms, 0, "dev-b"),
    );

    let (merged, changed) = merge_card_payload(Some(&local), &remote, &tombstones, false);
    assert!(changed);
    assert_eq!(merged["desktopLayout"], json!({ "x": 50, "y": 50 }));
    assert_eq!(merged["hidden"], json!(false));

    let items = merged["items"].as_array().expect("items 应为数组");
    let ids: Vec<&str> = items.iter().filter_map(|v| v["id"].as_str()).collect();
    assert!(ids.contains(&"wechat"));
    assert!(ids.contains(&"dingtalk"));
    assert!(!ids.contains(&"deleted-old"), "墓碑较新时必须阻止复活");
    assert!(ids.contains(&"resurrected"), "条目较新时必须允许复活");
}

#[test]
fn merge_card_without_local_and_unchanged_and_local_title_wins() {
    let remote = json!({
        "id": "remote-card",
        "kind": "plugin",
        "pluginTypeId": "vendor.custom",
        "title": "远端新卡",
        "desktopLayout": { "x": 10, "y": 20 },
        "hidden": true,
        "unknownPayload": { "ver": 3 },
        "items": [
            { "id": "alive", "name": "保留", "_syncHlc": { "wallMs": 500, "counter": 0, "deviceId": "b" } },
            { "id": "gone", "name": "删除", "_syncHlc": { "wallMs": 100, "counter": 0, "deviceId": "b" } }
        ]
    });
    let mut tombstones = TombstoneSet::default();
    tombstones
        .items
        .insert("gone".to_string(), tomb("gone", 300, 0, "a"));

    let (merged, changed) = merge_card_payload(None, &remote, &tombstones, false);
    assert!(changed);
    assert!(merged.get("desktopLayout").is_none());
    assert!(merged.get("hidden").is_none());
    assert_eq!(merged["unknownPayload"], json!({ "ver": 3 }));
    assert_eq!(merged["items"].as_array().expect("items 应为数组").len(), 1);

    let same = json!({
        "id": "same-1",
        "kind": "container",
        "title": "不变",
        "desktopLayout": { "x": 1, "y": 2 },
        "items": [{ "id": "a", "name": "A" }]
    });
    let (same_out, same_changed) =
        merge_card_payload(Some(&same), &same, &TombstoneSet::default(), false);
    assert!(!same_changed);
    assert_eq!(same_out, same);

    let local_newer = json!({
        "id": "c-1",
        "kind": "container",
        "title": "本地较新标题",
        "_syncTitleHlc": { "wallMs": 5000, "counter": 0, "deviceId": "dev-a" },
        "pluginConfig": { "keepLocal": true },
        "items": [{ "id": "i-1", "label": "旧", "extraLocal": 1, "_syncHlc": { "wallMs": 900, "counter": 0, "deviceId": "dev-a" } }]
    });
    let remote_older = json!({
        "id": "c-1",
        "kind": "container",
        "title": "远端较旧标题",
        "_syncTitleHlc": { "wallMs": 2000, "counter": 0, "deviceId": "dev-b" },
        "items": [{ "id": "i-1", "label": "远端更旧", "extraRemote": 2, "_syncHlc": { "wallMs": 500, "counter": 0, "deviceId": "dev-b" } }]
    });
    let (m2, c2) = merge_card_payload(
        Some(&local_newer),
        &remote_older,
        &TombstoneSet::default(),
        false,
    );
    assert!(c2);
    assert_eq!(m2["title"], json!("本地较新标题"));
    assert_eq!(m2["pluginConfig"]["keepLocal"], json!(true));
    assert_eq!(m2["items"][0]["label"], json!("旧"));
    assert_eq!(m2["items"][0]["extraLocal"], json!(1));
    assert_eq!(m2["items"][0]["extraRemote"], json!(2));
}

#[test]
fn resolve_note_sync_covers_all_three_way_outcomes_and_frontmatter() {
    let base = "---\ntitle: 周报\n---\n初始内容";
    let base_hash = sha256_prefixed(base.as_bytes());
    let local_edit = "---\ntitle: 周报\n---\n本地修改";
    let remote_edit = "---\ntitle: 周报\n---\n远端修改";

    assert_eq!(
        resolve_note_sync(
            Some(&base_hash),
            Some(base),
            Some(base),
            "n1",
            "dev-b",
            "t",
            false
        ),
        NoteMergeOutcome::Noop
    );
    assert_eq!(
        resolve_note_sync(
            Some(&base_hash),
            Some(base),
            Some(remote_edit),
            "n1",
            "dev-b",
            "t",
            false
        ),
        NoteMergeOutcome::PullRemote {
            content: remote_edit.to_string(),
        }
    );
    assert_eq!(
        resolve_note_sync(
            Some(&base_hash),
            Some(local_edit),
            Some(base),
            "n1",
            "dev-b",
            "t",
            false
        ),
        NoteMergeOutcome::PushLocal {
            content: local_edit.to_string(),
        }
    );
    assert_eq!(
        resolve_note_sync(Some(&base_hash), Some(base), None, "n1", "dev-b", "t", true),
        NoteMergeOutcome::DeleteLocal
    );
    assert_eq!(
        resolve_note_sync(
            Some(&base_hash),
            Some(local_edit),
            None,
            "n1",
            "dev-b",
            "t",
            true
        ),
        NoteMergeOutcome::PushLocal {
            content: local_edit.to_string(),
        }
    );
    assert_eq!(
        resolve_note_sync(
            Some(&base_hash),
            None,
            Some(base),
            "n1",
            "dev-b",
            "t",
            false
        ),
        NoteMergeOutcome::DeleteRemote
    );
    assert_eq!(
        resolve_note_sync(None, None, Some(remote_edit), "n1", "dev-b", "t", false),
        NoteMergeOutcome::PullRemote {
            content: remote_edit.to_string(),
        }
    );

    match resolve_note_sync(
        Some(&base_hash),
        Some(local_edit),
        Some(remote_edit),
        "n1",
        "device-xyz999",
        "20261224",
        false,
    ) {
        NoteMergeOutcome::ConflictCopy {
            local_content,
            conflict_id,
            conflict_title,
            conflict_content,
        } => {
            assert_eq!(local_content, local_edit);
            assert_eq!(conflict_id, "n1__conflict_device_20261224");
            assert_eq!(conflict_title, "周报 (冲突副本-device)");
            assert!(conflict_content.contains("title: 周报 (冲突副本-device)"));
            assert!(conflict_content.contains("远端修改"));
        }
        other => panic!("预期 ConflictCopy，实际: {other:?}"),
    }

    // 带引号 title 与无 frontmatter 的冲突副本
    let quoted_base = "---\ntitle: \"设计\"\n---\n原文";
    let quoted_hash = sha256_prefixed(quoted_base.as_bytes());
    let quoted_local = "---\ntitle: \"设计\"\n---\n甲";
    let quoted_remote = "---\ntitle: \"设计\"\n---\n乙";
    if let NoteMergeOutcome::ConflictCopy {
        conflict_title,
        conflict_content,
        ..
    } = resolve_note_sync(
        Some(&quoted_hash),
        Some(quoted_local),
        Some(quoted_remote),
        "d1",
        "dev123456",
        "1",
        false,
    ) {
        assert_eq!(conflict_title, "设计 (冲突副本-dev123)");
        assert!(conflict_content.contains("title: \"设计 (冲突副本-dev123)\""));
    } else {
        panic!("预期 ConflictCopy");
    }

    if let NoteMergeOutcome::ConflictCopy {
        conflict_id,
        conflict_title,
        conflict_content,
        ..
    } = resolve_note_sync(
        Some(&base_hash),
        Some("本地无头"),
        Some("远端无头"),
        "plain",
        "ab!@#cdef",
        "2",
        false,
    ) {
        assert_eq!(conflict_id, "plain__conflict_abcdef_2");
        assert_eq!(conflict_title, "plain (冲突副本-abcdef)");
        assert!(conflict_content.starts_with("---\ntitle: plain (冲突副本-abcdef)\n---\n"));
    } else {
        panic!("预期 ConflictCopy");
    }
}

#[test]
fn merge_reminders_remaps_unions_events_and_handles_tombstones() {
    let ev = |action: &str, at: &str, note: Option<&str>| ReminderSyncEvent {
        occurrence_at: "2026-12-24T09:00:00Z".to_string(),
        action: action.to_string(),
        at: at.to_string(),
        note: note.map(ToOwned::to_owned),
    };
    let local = vec![
        reminder(
            "local-todo-id",
            Some("plugin:builtin.todo"),
            "item-1",
            "旧标题",
            100,
            "dev-a",
            vec![ev("fired", "2026-12-24T09:00:01Z", None)],
        ),
        reminder("card-x", None, "item-del", "已删除", 100, "dev-a", vec![]),
    ];
    let remote = vec![
        reminder(
            "remote-todo-id",
            Some("plugin:builtin.todo"),
            "item-1",
            "新标题",
            200,
            "dev-b",
            vec![
                ev("fired", "2026-12-24T09:00:02Z", Some("远端补充")),
                ev("done", "2026-12-24T09:05:00Z", None),
            ],
        ),
        reminder(
            "remote-todo-id",
            Some("plugin:builtin.todo"),
            "item-2",
            "仅远端提醒",
            300,
            "dev-b",
            vec![],
        ),
        reminder("card-z", None, "r-1", "已复活提醒", 900, "dev-b", vec![]),
    ];

    let mut tombstones = TombstoneSet::default();
    tombstones.reminders.insert(
        "card-x:item-del".to_string(),
        tomb("card-x:item-del", 500, 0, "dev-b"),
    );
    tombstones.reminders.insert(
        "card-z:r-1".to_string(),
        tomb("card-z:r-1", 500, 0, "dev-a"),
    );

    let mut bindings = BTreeMap::new();
    bindings.insert(
        "plugin:builtin.todo".to_string(),
        "local-todo-id".to_string(),
    );

    let merged = merge_reminders(&local, &remote, &tombstones, &bindings);
    assert_eq!(merged.len(), 3);
    let r1 = merged
        .iter()
        .find(|r| r.source_entry_id == "item-1")
        .expect("item-1");
    assert_eq!(r1.title, "新标题");
    assert_eq!(r1.producer_card_id, "local-todo-id");
    assert_eq!(r1.events.len(), 2);
    let r2 = merged
        .iter()
        .find(|r| r.source_entry_id == "item-2")
        .expect("item-2");
    assert_eq!(r2.producer_card_id, "local-todo-id");
    assert!(merged.iter().any(|r| r.source_entry_id == "r-1"));
}

#[test]
fn merge_clipboard_handles_dedupe_pin_oversize_image_and_tombstone() {
    let huge = "a".repeat(MAX_CLIPBOARD_TEXT_BYTES + 1);
    let hello_key = clipboard_dedupe_key("text", "你好");
    let deleted_key = clipboard_dedupe_key("text", "已删");
    let unpin_key = clipboard_dedupe_key("text", "置顶切换");

    let local = vec![
        clip("text", "你好", true, 1000, 200, "dev-a"),
        clip("image", "base64-img", false, 9000, 900, "dev-a"),
        clip("text", "已删", false, 500, 100, "dev-a"),
        clip("text", "置顶切换", true, 1000, 200, "dev-a"),
    ];
    let remote = vec![
        clip("text", "你好", false, 1200, 150, "dev-b"),
        clip("link", "https://example.com", false, 5000, 300, "dev-b"),
        clip("text", &huge, false, 6000, 400, "dev-b"),
        clip("text", "置顶切换", false, 1500, 400, "dev-b"),
    ];

    let mut tombstones = TombstoneSet::default();
    tombstones
        .clipboard
        .insert(deleted_key.clone(), tomb(&deleted_key, 250, 0, "dev-b"));
    tombstones
        .clipboard
        .insert(unpin_key.clone(), tomb(&unpin_key, 100, 0, "dev-c"));

    let (merged, skipped_oversize) = merge_clipboard_text(&local, &remote, &tombstones);
    assert_eq!(skipped_oversize, 1);
    assert_eq!(merged.len(), 3);
    // 置顶项排最前；旧 HLC 未置顶不覆盖本地置顶
    assert_eq!(merged[0].content, "你好");
    assert!(merged[0].pinned);
    assert_eq!(merged[0].dedupe_key, hello_key);
    assert_eq!(merged[1].content, "https://example.com");
    // 较新 HLC 的取消置顶生效且允许墓碑后复活
    assert_eq!(merged[2].content, "置顶切换");
    assert!(!merged[2].pinned);
    assert_eq!(merged[2].created_at_ms, 1500);
}

#[test]
fn gc_tombstones_removes_only_entries_older_than_max_age_days() {
    let day_ms = 86_400_000_i64;
    let now = 200 * day_ms;
    let expired_wall = now - (TOMBSTONE_GC_DAYS * day_ms + 1);
    let boundary_wall = now - (TOMBSTONE_GC_DAYS * day_ms);

    let mut set = TombstoneSet::default();
    set.cards
        .insert("old-c".to_string(), tomb("old-c", expired_wall, 0, "a"));
    set.cards
        .insert("keep-c".to_string(), tomb("keep-c", boundary_wall, 0, "a"));
    set.items
        .insert("old-i".to_string(), tomb("old-i", expired_wall, 0, "a"));
    set.notes
        .insert("old-n".to_string(), tomb("old-n", expired_wall, 0, "a"));
    set.reminders
        .insert("old-r".to_string(), tomb("old-r", expired_wall, 0, "a"));
    set.clipboard
        .insert("old-p".to_string(), tomb("old-p", expired_wall, 0, "a"));

    let removed = gc_tombstones(&mut set, now, TOMBSTONE_GC_DAYS);
    assert_eq!(removed, 5);
    assert!(set.cards.contains_key("keep-c"));
    assert!(set.items.is_empty());
    assert!(set.notes.is_empty());
    assert!(set.reminders.is_empty());
    assert!(set.clipboard.is_empty());
}

#[test]
fn review_regressions_hlc_plugin_todos_note_tombstone_crlf_and_events() {
    // 1. winner 无 _syncHlc 而 loser 含旧 _syncHlc 时，顶层与条目均不得残留旧 _syncHlc
    let local_card = json!({
        "id": "hlc-1",
        "kind": "container",
        "title": "HLC测试",
        "updatedAt": "2026-12-24T01:00:00Z",
        "_syncHlc": { "wallMs": 1_000, "counter": 0, "deviceId": "dev-a" },
        "items": [{
            "id": "e-1",
            "name": "旧条目",
            "updatedAt": "2026-12-24T01:00:00Z",
            "_syncHlc": { "wallMs": 1_000, "counter": 0, "deviceId": "dev-a" }
        }],
        // 2. 仅 local 有 pluginConfig 时，todos 仍须受墓碑过滤
        "pluginConfig": {
            "todos": [
                { "id": "todo-del", "text": "应被墓碑过滤", "updatedAt": "2026-12-24T01:00:00Z" },
                { "id": "todo-keep", "text": "应保留", "updatedAt": "2026-12-24T05:00:00Z" }
            ]
        }
    });
    let remote_card = json!({
        "id": "hlc-1",
        "kind": "container",
        "title": "HLC测试",
        "updatedAt": "2026-12-24T06:00:00Z",
        "items": [{
            "id": "e-1",
            "name": "新条目无HLC",
            "updatedAt": "2026-12-24T06:00:00Z"
        }]
    });
    let mut tombstones = TombstoneSet::default();
    let del_ms = chrono::DateTime::parse_from_rfc3339("2026-12-24T03:00:00Z")
        .expect("RFC3339 合法")
        .timestamp_millis();
    tombstones
        .items
        .insert("todo-del".to_string(), tomb("todo-del", del_ms, 0, "dev-b"));

    let (merged, changed) = merge_card_payload(Some(&local_card), &remote_card, &tombstones, false);
    assert!(changed);
    assert!(
        merged.get("_syncHlc").is_none(),
        "卡片顶层 winner 无 _syncHlc 时不得保留 loser 的旧 _syncHlc"
    );
    assert_eq!(merged["items"][0]["name"], json!("新条目无HLC"));
    assert!(
        merged["items"][0].get("_syncHlc").is_none(),
        "winner 无 _syncHlc 时不得保留 loser 的旧 _syncHlc"
    );
    let todos = merged["pluginConfig"]["todos"]
        .as_array()
        .expect("todos 应为数组");
    assert_eq!(todos.len(), 1);
    assert_eq!(todos[0]["id"], json!("todo-keep"));

    // 3. resolve_note_sync：无 base_hash 的本地新随笔遇 tombstoned 不得误删；同内容但 tombstoned && local_matches_base 应 DeleteLocal
    let base = "---\ntitle: 基准\n---\n原文";
    let base_hash = sha256_prefixed(base.as_bytes());
    assert_eq!(
        resolve_note_sync(None, Some("本地新随笔"), None, "new-1", "dev-b", "t", true),
        NoteMergeOutcome::PushLocal {
            content: "本地新随笔".to_string(),
        }
    );
    assert_eq!(
        resolve_note_sync(
            Some(&base_hash),
            Some(base),
            Some(base),
            "del-1",
            "dev-b",
            "t",
            true
        ),
        NoteMergeOutcome::DeleteLocal
    );

    // 4. CRLF frontmatter 与缩进子键 `  title:` 不得被误改
    let crlf_local = "---\r\nmeta:\r\n  title: 子标题\r\ntitle: 主标题\r\n---\r\n本地正文";
    let crlf_remote = "---\r\nmeta:\r\n  title: 子标题\r\ntitle: 主标题\r\n---\r\n远端正文";
    if let NoteMergeOutcome::ConflictCopy {
        conflict_title,
        conflict_content,
        ..
    } = resolve_note_sync(
        Some(&base_hash),
        Some(crlf_local),
        Some(crlf_remote),
        "crlf-1",
        "dev999",
        "1",
        false,
    ) {
        assert_eq!(conflict_title, "主标题 (冲突副本-dev999)");
        assert!(conflict_content.contains("  title: 子标题\r\n"));
        assert!(conflict_content.contains("\r\ntitle: 主标题 (冲突副本-dev999)\r\n"));
        assert!(conflict_content.ends_with("远端正文"));
    } else {
        panic!("预期 ConflictCopy");
    }

    // 5. 提醒事件时间戳按 RFC3339 偏移比较（+08:00 的 17:01 晚于 Z 的 09:00）且 unique_key 去空白命中绑定
    let r_local = reminder(
        "old-id",
        Some("  plugin:builtin.todo  "),
        "tz-1",
        "时区",
        100,
        "dev-a",
        vec![ReminderSyncEvent {
            occurrence_at: "2026-12-24T09:00:00Z".to_string(),
            action: "fired".to_string(),
            at: "2026-12-24T09:00:30Z".to_string(),
            note: Some("较早".to_string()),
        }],
    );
    let r_remote = reminder(
        "other-id",
        Some("plugin:builtin.todo"),
        "tz-1",
        "时区",
        100,
        "dev-a",
        vec![ReminderSyncEvent {
            occurrence_at: "2026-12-24T09:00:00Z".to_string(),
            action: "fired".to_string(),
            at: "2026-12-24T17:01:00+08:00".to_string(),
            note: Some("较晚".to_string()),
        }],
    );
    let mut bindings = BTreeMap::new();
    bindings.insert(
        "plugin:builtin.todo".to_string(),
        "local-mapped".to_string(),
    );
    let merged_r = merge_reminders(&[r_local], &[r_remote], &TombstoneSet::default(), &bindings);
    assert_eq!(merged_r.len(), 1);
    assert_eq!(merged_r[0].producer_card_id, "local-mapped");
    assert_eq!(merged_r[0].events[0].note.as_deref(), Some("较晚"));
}
