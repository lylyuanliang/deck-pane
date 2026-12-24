// 云同步本地数据桥接：卡片键/布局、剪贴板与提醒 SQLite 读写（不包含网络逻辑）
use crate::storage::clipboard_db::ClipboardDb;
use crate::sync::checklist::canonical_card_key;
use crate::sync::envelope::sha256_prefixed;
use crate::sync::merge::clipboard_dedupe_key;
use crate::sync::state::rfc3339_from_ms;
use crate::sync::types::ClipboardSyncItem;
use crate::sync::types::Hlc;
use crate::sync::types::ReminderSyncEvent;
use crate::sync::types::ReminderSyncRecord;
use crate::sync::types::SyncStateFile;
use rusqlite::params;
use rusqlite::Connection;
use serde_json::Value;
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::path::Path;

type ExistingReminderRow = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
);

/// 读取卡片类型标识：插件卡取 `pluginTypeId`，核心卡取 `kind`
pub fn card_type_id(card: &Value) -> String {
    let kind = card.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "plugin" {
        card.get("pluginTypeId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        kind.to_string()
    }
}

/// 生成与前端 `uniqueCardKey` 一致的规范卡片身份键
pub fn card_unique_key(card: &Value) -> String {
    let kind = card.get("kind").and_then(Value::as_str).unwrap_or("");
    let plugin_type = card.get("pluginTypeId").and_then(Value::as_str);
    canonical_card_key(kind, plugin_type)
}

fn rects_overlap(a: &Value, b: &Value) -> bool {
    let ax = a.get("xPct").and_then(Value::as_f64).unwrap_or(0.0) * 1920.0;
    let ay = a.get("yPct").and_then(Value::as_f64).unwrap_or(0.0) * 1080.0;
    let aw = a.get("width").and_then(Value::as_f64).unwrap_or(304.0);
    let ah = a.get("height").and_then(Value::as_f64).unwrap_or(288.0);
    let bx = b.get("xPct").and_then(Value::as_f64).unwrap_or(0.0) * 1920.0;
    let by = b.get("yPct").and_then(Value::as_f64).unwrap_or(0.0) * 1080.0;
    let bw = b.get("width").and_then(Value::as_f64).unwrap_or(304.0);
    let bh = b.get("height").and_then(Value::as_f64).unwrap_or(288.0);
    ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by
}

/// 为云端新拉取到本机的卡片寻找近似空位，并补齐仅本机使用的布局/显隐字段
pub fn attach_local_layout(
    cards: &mut Vec<Value>,
    mut card: Value,
    hidden_in_drawer: bool,
) -> Value {
    let existing_layouts: Vec<Value> = cards
        .iter()
        .filter_map(|c| c.get("desktopLayout").cloned())
        .collect();
    let width = 304.0;
    let height = 288.0;
    let mut chosen = None;
    'search: for row in 0..8 {
        for col in 0..8 {
            let candidate = serde_json::json!({
                "xPct": ((20.0 + col as f64 * 334.0) / 1920.0 * 10000.0).round() / 10000.0,
                "yPct": ((20.0 + row as f64 * 318.0) / 1080.0 * 10000.0).round() / 10000.0,
                "width": width as i32,
                "height": height as i32
            });
            if !existing_layouts
                .iter()
                .any(|r| rects_overlap(r, &candidate))
            {
                chosen = Some(candidate);
                break 'search;
            }
        }
    }
    let layout = chosen.unwrap_or_else(
        || serde_json::json!({ "xPct": 0.05, "yPct": 0.05, "width": 304, "height": 288 }),
    );
    let drawer_order = cards.len() as i64;
    if let Some(obj) = card.as_object_mut() {
        obj.insert("desktopLayout".into(), layout);
        obj.insert("hidden".into(), Value::Bool(false));
        obj.insert("collapsed".into(), Value::Bool(false));
        obj.insert("hiddenInDrawer".into(), Value::Bool(hidden_in_drawer));
        obj.insert("pinnedInDrawer".into(), Value::Bool(!hidden_in_drawer));
        obj.insert("drawerOrder".into(), Value::from(drawer_order));
    }
    cards.push(card.clone());
    card
}

fn parse_rfc3339_ms(raw: Option<&str>) -> Option<i64> {
    let text = raw?.trim();
    chrono::DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn parse_json_text(raw: Option<String>) -> Option<Value> {
    let text = raw?;
    serde_json::from_str(&text).ok()
}

/// 读取本地文本/链接剪贴板历史并附加稳定 HLC（用于与远端合并）
pub fn read_clipboard_sync(
    db: &ClipboardDb,
    state: &SyncStateFile,
) -> Result<Vec<ClipboardSyncItem>, String> {
    let conn = db.sync_connection();
    let mut stmt = conn
        .prepare(
            "SELECT kind, content, pinned, created_at FROM clipboard_history
             WHERE kind IN ('text','link')
             ORDER BY pinned DESC, created_at DESC, rowid DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            let kind: String = row.get(0)?;
            let content: String = row.get(1)?;
            let pinned: i32 = row.get(2)?;
            let created_at: i64 = row.get(3)?;
            Ok((kind, content, pinned != 0, created_at))
        })
        .map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    for row in rows {
        let (kind, content, pinned, created_at) = row.map_err(|e| e.to_string())?;
        // 剪贴板历史表内的 created_at 为纳秒时间戳；同步载荷统一使用毫秒
        let created_at_ms = if created_at > 10_000_000_000_000 {
            created_at / 1_000_000
        } else {
            created_at
        };
        let dedupe_key = clipboard_dedupe_key(&kind, &content);
        let map_key = format!("clipboard:{dedupe_key}");
        let hlc = state
            .entity_hlcs
            .get(&map_key)
            .cloned()
            .unwrap_or_else(|| Hlc::new(created_at_ms, 0, state.device_id.clone()));
        items.push(ClipboardSyncItem {
            dedupe_key,
            kind,
            content,
            pinned,
            created_at_ms,
            hlc,
        });
    }
    Ok(items)
}

/// 将合并后的文本/链接列表落盘到剪贴板库，并按本地文本配额淘汰（淘汰不产生云端墓碑）
pub fn apply_clipboard_sync(db: &ClipboardDb, items: &[ClipboardSyncItem]) -> Result<bool, String> {
    let conn = db.sync_connection();
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut existing: BTreeMap<String, (String, String, bool, String)> = BTreeMap::new();
    {
        let mut stmt = tx
            .prepare("SELECT id, kind, content, pinned, content FROM clipboard_history WHERE kind IN ('text','link')")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i32>(3)? != 0,
                    r.get::<_, String>(4)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (id, kind, content, pinned, raw_content) = row.map_err(|e| e.to_string())?;
            existing.insert(
                clipboard_dedupe_key(&kind, &content),
                (id, kind, pinned, raw_content),
            );
        }
    }
    let mut desired: BTreeMap<String, &ClipboardSyncItem> = BTreeMap::new();
    for item in items {
        if item.kind == "text" || item.kind == "link" {
            let key = clipboard_dedupe_key(&item.kind, &item.content);
            desired.insert(key, item);
        }
    }
    let mut changed = false;
    for (key, (id, _, _, content)) in existing.iter() {
        if !desired.contains_key(key)
            && content.len() <= crate::sync::merge::MAX_CLIPBOARD_TEXT_BYTES
        {
            let n = tx
                .execute("DELETE FROM clipboard_history WHERE id = ?1", params![id])
                .map_err(|e| e.to_string())?;
            changed |= n > 0;
        }
    }
    for (key, item) in desired {
        let created_at_ns = item.created_at_ms.saturating_mul(1_000_000);
        if let Some((id, kind, pinned, _)) = existing.get(&key) {
            if *kind != item.kind || *pinned != item.pinned {
                tx.execute(
                    "UPDATE clipboard_history SET kind = ?2, pinned = ?3, created_at = ?4 WHERE id = ?1",
                    params![id, item.kind, if item.pinned { 1 } else { 0 }, created_at_ns],
                )
                .map_err(|e| e.to_string())?;
                changed = true;
            }
        } else {
            let mut id = format!("sync-{}", &key[7..31.min(key.len())]);
            if existing
                .values()
                .any(|(existing_id, _, _, _)| existing_id == &id)
            {
                id = format!("sync-{}", &sha256_prefixed(key.as_bytes())[7..39]);
            }
            tx.execute(
                "INSERT INTO clipboard_history (id, kind, content, image_path, pinned, created_at)
                 VALUES (?1, ?2, ?3, NULL, ?4, ?5)",
                params![
                    id,
                    item.kind,
                    item.content,
                    if item.pinned { 1 } else { 0 },
                    created_at_ns
                ],
            )
            .map_err(|e| e.to_string())?;
            changed = true;
        }
    }
    // 与本地 ClipboardDb::evict_overflow_in_tx 相同的文本配额规则：置顶条目豁免
    let limit = db.sync_text_limit();
    let evicted = tx
        .execute(
            "DELETE FROM clipboard_history
             WHERE kind != 'image' AND pinned = 0 AND id NOT IN (
               SELECT id FROM clipboard_history
               WHERE kind != 'image' AND pinned = 0
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?1
             )",
            params![limit],
        )
        .map_err(|e| e.to_string())?;
    changed |= evicted > 0;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(changed)
}

/// 读取全部提醒规则与事件流水，生成可跨设备合并的同步记录
pub fn read_reminders_sync(
    db_path: &Path,
    state: &SyncStateFile,
    card_unique_keys: &BTreeMap<String, String>,
) -> Result<Vec<ReminderSyncRecord>, String> {
    let conn = Connection::open(db_path).map_err(|e| format!("打开提醒数据库失败: {e}"))?;
    conn.busy_timeout(std::time::Duration::from_millis(5000))
        .map_err(|e| e.to_string())?;
    let mut events: BTreeMap<String, Vec<ReminderSyncEvent>> = BTreeMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT reminder_id, occurrence_at, action, at, note FROM reminder_events
                 ORDER BY occurrence_at ASC, at ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    ReminderSyncEvent {
                        occurrence_at: r.get(1)?,
                        action: r.get(2)?,
                        at: r.get(3)?,
                        note: r.get(4)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (rid, event) = row.map_err(|e| e.to_string())?;
            events.entry(rid).or_default().push(event);
        }
    }
    let mut stmt = conn
        .prepare(
            "SELECT id, producer_card_id, source_entry_id, source_kind, open_target,
                    title, body, kind, fire_at, recurrence, state, paused_at, archived_at,
                    payload, delivery, updated_at
             FROM reminders ORDER BY created_at ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, Option<String>>(8)?,
                r.get::<_, Option<String>>(9)?,
                r.get::<_, String>(10)?,
                r.get::<_, Option<String>>(11)?,
                r.get::<_, Option<String>>(12)?,
                r.get::<_, Option<String>>(13)?,
                r.get::<_, Option<String>>(14)?,
                r.get::<_, Option<String>>(15)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        let (
            id,
            producer_card_id,
            source_entry_id,
            _source_kind,
            open_target,
            title,
            body,
            kind,
            fire_at,
            recurrence,
            state_str,
            paused_at,
            archived_at,
            payload,
            delivery,
            updated_at,
        ) = row.map_err(|e| e.to_string())?;
        let unique_key = card_unique_keys.get(&producer_card_id).cloned();
        let canonical = unique_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&producer_card_id);
        let map_key = format!("reminder:{canonical}:{source_entry_id}");
        let hlc = state.entity_hlcs.get(&map_key).cloned().unwrap_or_else(|| {
            Hlc::new(
                parse_rfc3339_ms(updated_at.as_deref()).unwrap_or(0),
                0,
                state.device_id.clone(),
            )
        });
        out.push(ReminderSyncRecord {
            producer_card_id,
            producer_card_unique_key: unique_key,
            source_entry_id,
            title,
            body,
            kind,
            fire_at,
            recurrence: parse_json_text(recurrence),
            state: state_str,
            paused_at,
            archived_at,
            delivery,
            open_target: open_target.map(Value::String),
            payload: parse_json_text(payload),
            events: events.remove(&id).unwrap_or_default(),
            hlc,
        });
    }
    Ok(out)
}

fn reminder_map_key(
    record: &ReminderSyncRecord,
    _card_unique_keys: &BTreeMap<String, String>,
) -> String {
    let producer = record
        .producer_card_unique_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&record.producer_card_id);
    format!("reminder:{producer}:{}", record.source_entry_id)
}

/// 将合并后的提醒规则与事件落盘；删除已被墓碑移除的本地规则
pub fn apply_reminders_sync(
    db_path: &Path,
    merged: &[ReminderSyncRecord],
    card_unique_keys: &BTreeMap<String, String>,
) -> Result<bool, String> {
    let mut conn = Connection::open(db_path).map_err(|e| format!("打开提醒数据库失败: {e}"))?;
    conn.busy_timeout(std::time::Duration::from_millis(5000))
        .map_err(|e| e.to_string())?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let mut existing: BTreeMap<String, ExistingReminderRow> = BTreeMap::new();
    {
        let mut stmt = tx
            .prepare(
                "SELECT id, producer_card_id, source_entry_id, producer_plugin_id,
                        source_kind, source_name, created_at
                 FROM reminders",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, String>(6)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (id, card_id, source_entry_id, plugin_id, source_kind, source_name, created_at) =
                row.map_err(|e| e.to_string())?;
            let canonical = card_unique_keys
                .get(&card_id)
                .map(String::as_str)
                .unwrap_or(&card_id)
                .to_string();
            existing.insert(
                format!("reminder:{canonical}:{source_entry_id}"),
                (id, plugin_id, source_kind, source_name, created_at),
            );
        }
    }
    let desired_keys: BTreeSet<String> = merged
        .iter()
        .map(|record| reminder_map_key(record, card_unique_keys))
        .collect();
    let mut changed = false;
    for (key, (id, _, _, _, _)) in existing.iter() {
        if !desired_keys.contains(key) {
            tx.execute(
                "DELETE FROM reminder_events WHERE reminder_id = ?1",
                params![id],
            )
            .map_err(|e| e.to_string())?;
            tx.execute("DELETE FROM reminders WHERE id = ?1", params![id])
                .map_err(|e| e.to_string())?;
            changed = true;
        }
    }
    for record in merged {
        let key = reminder_map_key(record, card_unique_keys);
        let existing_row = existing.get(&key);
        let updated_at = rfc3339_from_ms(record.hlc.wall_ms.max(0));
        let recurrence_text = record
            .recurrence
            .as_ref()
            .and_then(|v| serde_json::to_string(v).ok());
        let payload_text = record
            .payload
            .as_ref()
            .and_then(|v| serde_json::to_string(v).ok());
        let open_target = match &record.open_target {
            Some(Value::String(s)) => Some(s.clone()),
            Some(other) => Some(other.to_string()),
            None => None,
        };
        let id = if let Some((existing_id, _plugin_id, source_kind, source_name, created_at)) =
            existing_row
        {
            tx.execute(
                "UPDATE reminders SET
                   producer_card_id = ?2, source_kind = ?3, source_name = ?4, open_target = ?5,
                   title = ?6, body = ?7, kind = ?8, fire_at = ?9, recurrence = ?10,
                   state = ?11, paused_at = ?12, archived_at = ?13, payload = ?14,
                   delivery = ?15, updated_at = ?16
                 WHERE id = ?1",
                params![
                    existing_id,
                    record.producer_card_id,
                    source_kind.as_deref().unwrap_or("card"),
                    source_name,
                    open_target,
                    record.title,
                    record.body,
                    record.kind,
                    record.fire_at,
                    recurrence_text,
                    record.state,
                    record.paused_at,
                    record.archived_at,
                    payload_text,
                    record.delivery,
                    updated_at
                ],
            )
            .map_err(|e| e.to_string())?;
            let _ = created_at;
            existing_id.clone()
        } else {
            let digest = sha256_prefixed(key.as_bytes());
            let mut candidate = format!("rem-sync-{}", &digest[7..23]);
            let mut suffix = 0u32;
            while existing
                .values()
                .any(|(existing_id, _, _, _, _)| existing_id == &candidate)
            {
                suffix += 1;
                candidate = format!("rem-sync-{}-{suffix}", &digest[7..23]);
            }
            let source_kind = if record.producer_card_id.starts_with("ext:")
                || record.producer_card_id.starts_with("bus:")
            {
                "external"
            } else {
                "card"
            };
            tx.execute(
                "INSERT INTO reminders (
                   id, producer_card_id, producer_plugin_id, source_entry_id, source_kind,
                   source_name, open_target, title, body, kind, fire_at, recurrence, state,
                   paused_at, archived_at, payload, delivery, created_at, updated_at
                 ) VALUES (?1,?2,NULL,?3,?4,NULL,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?16)",
                params![
                    candidate,
                    record.producer_card_id,
                    record.source_entry_id,
                    source_kind,
                    open_target,
                    record.title,
                    record.body,
                    record.kind,
                    record.fire_at,
                    recurrence_text,
                    record.state,
                    record.paused_at,
                    record.archived_at,
                    payload_text,
                    record.delivery,
                    updated_at
                ],
            )
            .map_err(|e| e.to_string())?;
            candidate
        };
        tx.execute(
            "DELETE FROM reminder_events WHERE reminder_id = ?1",
            params![id],
        )
        .map_err(|e| e.to_string())?;
        for event in &record.events {
            if !matches!(event.action.as_str(), "fired" | "done" | "skip" | "snooze") {
                continue;
            }
            tx.execute(
                "INSERT INTO reminder_events (id, reminder_id, occurrence_at, action, at, note)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    format!("ev-{id}-{}-{}", event.occurrence_at, event.action),
                    id,
                    event.occurrence_at,
                    event.action,
                    event.at,
                    event.note
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        changed = true;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(changed)
}
