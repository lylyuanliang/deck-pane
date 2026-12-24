// WebDAV 云同步纯函数合并引擎（零 IO）
use crate::sync::envelope::sha256_prefixed;
use crate::sync::types::ClipboardSyncItem;
use crate::sync::types::Hlc;
use crate::sync::types::ReminderSyncEvent;
use crate::sync::types::ReminderSyncRecord;
use crate::sync::types::TombstoneEntry;
use crate::sync::types::TombstoneSet;
use serde_json::Map;
use serde_json::Value;
use std::collections::BTreeMap;

/// 卡片中仅限本机保留、严禁跨设备覆盖的布局与显示状态字段
pub const CARD_LAYOUT_LOCAL_FIELDS: &[&str] = &[
    "desktopLayout",
    "desktopLayoutsByViewport",
    "hidden",
    "collapsed",
    "hiddenInDrawer",
    "drawerOrder",
];

/// 单条同步剪贴板文本最大字节上限（256 KB）
pub const MAX_CLIPBOARD_TEXT_BYTES: usize = 256 * 1024;

/// 逻辑删除墓碑默认保留天数（超过 90 天可被 GC 回收）
pub const TOMBSTONE_GC_DAYS: i64 = 90;

/// 每日毫秒数
const MS_PER_DAY: i64 = 86_400_000;

/// 随笔三方合并判定结果
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoteMergeOutcome {
    Noop,
    PullRemote {
        content: String,
    },
    PushLocal {
        content: String,
    },
    DeleteLocal,
    DeleteRemote,
    ConflictCopy {
        local_content: String,
        conflict_id: String,
        conflict_title: String,
        conflict_content: String,
    },
}

/// 剥离卡片对象中仅限本机保留的布局与显示字段
pub fn strip_local_layout_fields(card: &Value) -> Value {
    let mut cloned = card.clone();
    if let Some(obj) = cloned.as_object_mut() {
        for field in CARD_LAYOUT_LOCAL_FIELDS {
            obj.remove(*field);
        }
    }
    cloned
}

/// 从 JSON 对象 Map 中解析指定字段的 HLC
fn parse_hlc_from_map(map: &Map<String, Value>, field: &str) -> Option<Hlc> {
    let raw = map.get(field)?;
    if raw.is_null() {
        return None;
    }
    serde_json::from_value::<Hlc>(raw.clone()).ok()
}

/// 从时间字段（RFC3339 字符串或毫秒整数）解析 Unix 毫秒时间戳
fn parse_timestamp_ms(value: Option<&Value>) -> i64 {
    let Some(val) = value else { return 0 };
    if let Some(ms) = val.as_i64() {
        return ms;
    }
    val.as_str()
        .and_then(|text| chrono::DateTime::parse_from_rfc3339(text.trim()).ok())
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0)
}

/// 计算卡片或条目的比较用 HLC（优先 `_syncHlc`，其次回退 `updatedAt` / `createdAt`）
fn extract_entry_hlc(value: &Value) -> Hlc {
    if let Some(hlc) = value
        .as_object()
        .and_then(|m| parse_hlc_from_map(m, "_syncHlc"))
    {
        return hlc;
    }
    let wall_ms =
        parse_timestamp_ms(value.get("updatedAt")).max(parse_timestamp_ms(value.get("createdAt")));
    let dev = value
        .get("_syncDeviceId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    Hlc::new(wall_ms, 0, dev)
}

/// 深度合并两个 JSON 对象：同名非对象字段取 `winner`，并完整透传 `loser` 独有的未知字段
fn merge_json_object_preserve_unknown(winner: &Value, loser: &Value) -> Value {
    let (Some(win_obj), Some(lose_obj)) = (winner.as_object(), loser.as_object()) else {
        return winner.clone();
    };
    let mut out = lose_obj.clone();
    for (key, win_val) in win_obj {
        let merged_val = match out.get(key) {
            Some(lose_val) if win_val.is_object() && lose_val.is_object() => {
                merge_json_object_preserve_unknown(win_val, lose_val)
            }
            _ => win_val.clone(),
        };
        out.insert(key.clone(), merged_val);
    }
    // 禁止把 loser 的旧 `_syncHlc` 残留进 winner，避免下次合并时钟倒退
    if !win_obj.contains_key("_syncHlc") {
        out.remove("_syncHlc");
    }
    Value::Object(out)
}

/// 判断条目是否被更新的墓碑逻辑删除（条目 HLC >= 墓碑 HLC 时保留/允许复活）
fn is_tombstoned(id: &str, entry_hlc: &Hlc, tombstones: &BTreeMap<String, TombstoneEntry>) -> bool {
    tombstones
        .get(id)
        .is_some_and(|entry| entry.hlc > *entry_hlc)
}

/// 按条目 `id` 执行条目级并集与 LWW 合并，支持未知子字段透传、墓碑防复活与更新复活
fn merge_entries_by_id(
    local_arr: Option<&[Value]>,
    remote_arr: Option<&[Value]>,
    tombstones: &BTreeMap<String, TombstoneEntry>,
) -> Vec<Value> {
    let mut order: Vec<String> = Vec::new();
    let mut entries: BTreeMap<String, (Hlc, Value)> = BTreeMap::new();
    let mut unkeyed: Vec<Value> = Vec::new();

    for (is_remote, maybe_arr) in [(false, local_arr), (true, remote_arr)] {
        for item in maybe_arr.into_iter().flatten() {
            let Some(id) = item.get("id").and_then(Value::as_str) else {
                if !is_remote || !unkeyed.contains(item) {
                    unkeyed.push(item.clone());
                }
                continue;
            };
            let hlc = extract_entry_hlc(item);
            if let Some((old_hlc, old_val)) = entries.get_mut(id) {
                let (winner, loser, next_hlc) = if hlc >= *old_hlc {
                    (item, &*old_val, hlc)
                } else {
                    (&*old_val, item, old_hlc.clone())
                };
                *old_val = merge_json_object_preserve_unknown(winner, loser);
                *old_hlc = next_hlc;
            } else {
                order.push(id.to_string());
                entries.insert(id.to_string(), (hlc, item.clone()));
            }
        }
    }

    let mut merged: Vec<Value> = order
        .into_iter()
        .filter_map(|id| {
            let (hlc, val) = entries.remove(&id)?;
            (!is_tombstoned(&id, &hlc, tombstones)).then_some(val)
        })
        .collect();
    merged.extend(unkeyed);
    merged
}

/// 若任一端对象含指定数组字段，则按墓碑与条目 ID 合并后写回对象
fn apply_merged_entry_array(
    obj: &mut Map<String, Value>,
    field: &str,
    local_owner: Option<&Value>,
    remote_owner: Option<&Value>,
    tombstones: &BTreeMap<String, TombstoneEntry>,
) {
    let local_arr = local_owner
        .and_then(|o| o.get(field))
        .and_then(Value::as_array)
        .map(Vec::as_slice);
    let remote_arr = remote_owner
        .and_then(|o| o.get(field))
        .and_then(Value::as_array)
        .map(Vec::as_slice);
    if local_arr.is_some() || remote_arr.is_some() {
        obj.insert(
            field.to_string(),
            Value::Array(merge_entries_by_id(local_arr, remote_arr, tombstones)),
        );
    }
}

/// 合并卡片的 `pluginConfig` 对象，透传两端未知键并对 `todos` 执行条目级合并
fn merge_plugin_config(
    local_cfg: Option<&Value>,
    remote_cfg: Option<&Value>,
    winner_is_remote: bool,
    item_tombstones: &BTreeMap<String, TombstoneEntry>,
) -> Option<Value> {
    let mut merged = match (local_cfg, remote_cfg) {
        (Some(l), Some(r)) if l.is_object() && r.is_object() => {
            let (win, lose) = if winner_is_remote { (r, l) } else { (l, r) };
            merge_json_object_preserve_unknown(win, lose)
        }
        (Some(l), Some(r)) => if winner_is_remote { r } else { l }.clone(),
        (None, Some(r)) => r.clone(),
        (Some(l), None) => l.clone(),
        (None, None) => return None,
    };
    if let Some(obj) = merged.as_object_mut() {
        apply_merged_entry_array(obj, "todos", local_cfg, remote_cfg, item_tombstones);
    }
    Some(merged)
}

/// 合并卡片标题：优先按 `_syncTitleHlc` 比较，缺失时回退远端更新策略
fn merge_card_title(
    merged: &mut Map<String, Value>,
    local_obj: &Map<String, Value>,
    remote_obj: &Map<String, Value>,
) {
    let take_remote = match (
        parse_hlc_from_map(local_obj, "_syncTitleHlc"),
        parse_hlc_from_map(remote_obj, "_syncTitleHlc"),
    ) {
        (Some(l), Some(r)) => r >= l,
        (None, Some(_)) => true,
        (Some(_), None) => false,
        (None, None) => remote_obj.get("title").is_some_and(|v| !v.is_null()),
    };
    let source = if take_remote { remote_obj } else { local_obj };
    for field in ["title", "_syncTitleHlc"] {
        if let Some(val) = source.get(field) {
            merged.insert(field.to_string(), val.clone());
        }
    }
}

/// 合并单张卡片载荷，返回 `(合并后卡片, 相对本机是否发生变化)`
pub fn merge_card_payload(
    local: Option<&Value>,
    remote: &Value,
    tombstones: &TombstoneSet,
    is_unique: bool,
) -> (Value, bool) {
    let Some(local_val) = local else {
        let mut stripped = strip_local_layout_fields(remote);
        if let Some(obj) = stripped.as_object_mut() {
            apply_merged_entry_array(obj, "items", None, Some(remote), &tombstones.items);
            if let Some(cfg) =
                merge_plugin_config(None, remote.get("pluginConfig"), true, &tombstones.items)
            {
                obj.insert("pluginConfig".to_string(), cfg);
            }
        }
        return (stripped, true);
    };

    let (Some(local_obj), Some(remote_obj)) = (local_val.as_object(), remote.as_object()) else {
        let stripped = strip_local_layout_fields(remote);
        return (stripped.clone(), stripped != *local_val);
    };

    let winner_is_remote = extract_entry_hlc(remote) >= extract_entry_hlc(local_val);
    // 先拷贝本机字段，确保本机布局与本机独有未知字段被原样保留
    let mut merged = local_obj.clone();
    for (key, remote_field) in remote_obj {
        if CARD_LAYOUT_LOCAL_FIELDS.contains(&key.as_str())
            || matches!(
                key.as_str(),
                "id" | "title" | "_syncTitleHlc" | "items" | "pluginConfig"
            )
        {
            continue;
        }
        match merged.get(key) {
            None => {
                merged.insert(key.clone(), remote_field.clone());
            }
            Some(local_field) if local_field.is_object() && remote_field.is_object() => {
                let sub = if winner_is_remote {
                    merge_json_object_preserve_unknown(remote_field, local_field)
                } else {
                    merge_json_object_preserve_unknown(local_field, remote_field)
                };
                merged.insert(key.clone(), sub);
            }
            Some(_) if winner_is_remote => {
                merged.insert(key.clone(), remote_field.clone());
            }
            Some(_) => {}
        }
    }

    // 卡片顶层若由远端胜出且远端无 `_syncHlc`，移除本机残留的旧 `_syncHlc`
    if winner_is_remote && !remote_obj.contains_key("_syncHlc") {
        merged.remove("_syncHlc");
    }

    // 唯一卡与已有本机卡均保留本机 id；仅本机缺失 id 时补齐远端 id
    if let Some(id) = local_obj
        .get("id")
        .filter(|_| is_unique || merged.contains_key("id"))
        .or_else(|| remote_obj.get("id"))
    {
        merged.insert("id".to_string(), id.clone());
    }

    merge_card_title(&mut merged, local_obj, remote_obj);
    apply_merged_entry_array(
        &mut merged,
        "items",
        Some(local_val),
        Some(remote),
        &tombstones.items,
    );
    if let Some(cfg) = merge_plugin_config(
        local_obj.get("pluginConfig"),
        remote_obj.get("pluginConfig"),
        winner_is_remote,
        &tombstones.items,
    ) {
        merged.insert("pluginConfig".to_string(), cfg);
    }

    let merged_value = Value::Object(merged);
    let changed = merged_value != *local_val;
    (merged_value, changed)
}

/// 从设备 ID 提取最多 6 位安全字符作为冲突副本标签
fn short_device_tag(remote_device_id: &str) -> String {
    let tag: String = remote_device_id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
        .take(6)
        .collect();
    if tag.is_empty() {
        "remote".to_string()
    } else {
        tag
    }
}

/// 在随笔正文 frontmatter 的 `title:` 后追加冲突副本后缀（无 frontmatter 时补齐头部）
fn build_conflict_note_content(
    note_id: &str,
    remote_content: &str,
    short_dev: &str,
) -> (String, String) {
    let suffix = format!(" (冲突副本-{short_dev})");
    let newline = if remote_content.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let fm_rest = remote_content
        .strip_prefix("---\r\n")
        .or_else(|| remote_content.strip_prefix("---\n"));

    if let Some(rest) = fm_rest {
        let mut lines = Vec::new();
        let mut cursor = 0usize;
        let mut closing_end = None;
        for seg in rest.split_inclusive('\n') {
            if seg.trim_end_matches(['\r', '\n']) == "---" {
                closing_end = Some(cursor + seg.len());
                break;
            }
            lines.push(seg.trim_end_matches(['\r', '\n']));
            cursor += seg.len();
        }
        if closing_end.is_none() && rest[cursor..].trim_end_matches('\r') == "---" {
            closing_end = Some(rest.len());
        }
        if let Some(body_start) = closing_end {
            let mut updated_title = None;
            let mut out: Vec<String> = lines.into_iter().map(ToOwned::to_owned).collect();
            for line in &mut out {
                if updated_title.is_none() && line.starts_with("title:") {
                    let colon = line.find(':').unwrap_or(5);
                    let raw = line[colon + 1..].trim();
                    let quoted = raw.len() >= 2
                        && ((raw.starts_with('"') && raw.ends_with('"'))
                            || (raw.starts_with('\'') && raw.ends_with('\'')));
                    let (q, inner) = if quoted {
                        (&raw[..1], &raw[1..raw.len() - 1])
                    } else {
                        ("", raw)
                    };
                    let title = format!("{inner}{suffix}");
                    *line = format!("{} {q}{title}{q}", &line[..=colon]);
                    updated_title = Some(title);
                }
            }
            let title = updated_title.unwrap_or_else(|| {
                let fallback = format!("{note_id}{suffix}");
                out.push(format!("title: {fallback}"));
                fallback
            });
            let body = &rest[body_start..];
            let content = format!(
                "---{newline}{}{newline}---{newline}{body}",
                out.join(newline)
            );
            return (title, content);
        }
    }

    let conflict_title = format!("{note_id}{suffix}");
    let content =
        format!("---{newline}title: {conflict_title}{newline}---{newline}{remote_content}");
    (conflict_title, content)
}

/// 随笔正文三方合并裁决
pub fn resolve_note_sync(
    base_hash: Option<&str>,
    local_content: Option<&str>,
    remote_content: Option<&str>,
    note_id: &str,
    remote_device_id: &str,
    ts_suffix: &str,
    tombstoned: bool,
) -> NoteMergeOutcome {
    let local_hash = local_content.map(|s| sha256_prefixed(s.as_bytes()));
    let remote_hash = remote_content.map(|s| sha256_prefixed(s.as_bytes()));
    let local_matches_base = base_hash.is_some() && local_hash.as_deref() == base_hash;
    let remote_matches_base = base_hash.is_some() && remote_hash.as_deref() == base_hash;

    match (local_content, remote_content) {
        (Some(_), _) if tombstoned && local_matches_base => NoteMergeOutcome::DeleteLocal,
        (Some(local), _) if tombstoned => NoteMergeOutcome::PushLocal {
            content: local.to_string(),
        },
        (Some(_), Some(_)) if local_hash == remote_hash => NoteMergeOutcome::Noop,
        (Some(_), Some(remote)) if local_matches_base => NoteMergeOutcome::PullRemote {
            content: remote.to_string(),
        },
        (Some(local), Some(_)) if remote_matches_base => NoteMergeOutcome::PushLocal {
            content: local.to_string(),
        },
        (Some(local), Some(remote)) => {
            let short_dev = short_device_tag(remote_device_id);
            let conflict_id = format!("{note_id}__conflict_{short_dev}_{ts_suffix}");
            let (conflict_title, conflict_content) =
                build_conflict_note_content(note_id, remote, &short_dev);
            NoteMergeOutcome::ConflictCopy {
                local_content: local.to_string(),
                conflict_id,
                conflict_title,
                conflict_content,
            }
        }
        (Some(local), None) => NoteMergeOutcome::PushLocal {
            content: local.to_string(),
        },
        (None, Some(_)) if tombstoned => NoteMergeOutcome::Noop,
        (None, Some(_)) if remote_matches_base => NoteMergeOutcome::DeleteRemote,
        (None, Some(remote)) => NoteMergeOutcome::PullRemote {
            content: remote.to_string(),
        },
        (None, None) => NoteMergeOutcome::Noop,
    }
}

/// 构造提醒规范键元组：`(producer_card_unique_key || producer_card_id, source_entry_id)`
fn reminder_canonical_key(record: &ReminderSyncRecord) -> (String, String) {
    let producer_key = record
        .producer_card_unique_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&record.producer_card_id);
    (producer_key.to_string(), record.source_entry_id.clone())
}

/// 构造提醒同步记录的墓碑键（格式：`<producer_key>:<source_entry_id>`）
pub fn reminder_tombstone_key(record: &ReminderSyncRecord) -> String {
    let (producer_key, source_entry_id) = reminder_canonical_key(record);
    format!("{producer_key}:{source_entry_id}")
}

/// 按 `(occurrence_at, action)` 对两组提醒事件流水求集合并集
fn union_reminder_events(
    a: &[ReminderSyncEvent],
    b: &[ReminderSyncEvent],
) -> Vec<ReminderSyncEvent> {
    let mut map: BTreeMap<(String, String), ReminderSyncEvent> = BTreeMap::new();
    for event in a.iter().chain(b.iter()) {
        let key = (event.occurrence_at.clone(), event.action.clone());
        let keep_existing = map.get(&key).is_some_and(|cur| {
            let cmp = match (
                chrono::DateTime::parse_from_rfc3339(cur.at.trim()),
                chrono::DateTime::parse_from_rfc3339(event.at.trim()),
            ) {
                (Ok(a), Ok(b)) => a.timestamp_millis().cmp(&b.timestamp_millis()),
                _ => cur.at.cmp(&event.at),
            };
            cmp.is_gt() || (cmp.is_eq() && cur.note.is_some())
        });
        if !keep_existing {
            map.insert(key, event.clone());
        }
    }
    map.into_values().collect()
}

/// 合并提醒记录：按规范键去重、按 HLC 合并主体、事件流水取并集并重映射唯一卡 ID
pub fn merge_reminders(
    local: &[ReminderSyncRecord],
    remote: &[ReminderSyncRecord],
    tombstones: &TombstoneSet,
    unique_bindings: &BTreeMap<String, String>,
) -> Vec<ReminderSyncRecord> {
    let mut merged_map: BTreeMap<(String, String), ReminderSyncRecord> = BTreeMap::new();
    for record in local.iter().chain(remote.iter()) {
        let key = reminder_canonical_key(record);
        if let Some(existing) = merged_map.get_mut(&key) {
            let events = union_reminder_events(&existing.events, &record.events);
            let fallback_unique = existing
                .producer_card_unique_key
                .clone()
                .or_else(|| record.producer_card_unique_key.clone());
            let mut winner = if record.hlc >= existing.hlc {
                record
            } else {
                &*existing
            }
            .clone();
            winner.events = events;
            if winner.producer_card_unique_key.is_none() {
                winner.producer_card_unique_key = fallback_unique;
            }
            *existing = winner;
        } else {
            merged_map.insert(key, record.clone());
        }
    }

    merged_map
        .into_values()
        .filter_map(|mut record| {
            let tomb_key = reminder_tombstone_key(&record);
            if is_tombstoned(&tomb_key, &record.hlc, &tombstones.reminders) {
                return None;
            }
            if let Some(local_id) = record
                .producer_card_unique_key
                .as_deref()
                .map(str::trim)
                .filter(|k| !k.is_empty())
                .and_then(|k| unique_bindings.get(k))
            {
                record.producer_card_id = local_id.clone();
            }
            Some(record)
        })
        .collect()
}

/// 计算剪贴板文本去重键
pub fn clipboard_dedupe_key(kind: &str, content: &str) -> String {
    sha256_prefixed(format!("{kind}\n{content}").as_bytes())
}

/// 合并剪贴板文本/链接条目，返回 `(合并排序后列表, 跳过超大条目数)`
///
/// 纯函数不接受配额参数，绝不因数量裁剪生成任何删除墓碑。
pub fn merge_clipboard_text(
    local: &[ClipboardSyncItem],
    remote: &[ClipboardSyncItem],
    tombstones: &TombstoneSet,
) -> (Vec<ClipboardSyncItem>, usize) {
    let mut skipped_oversize = 0usize;
    let mut map: BTreeMap<String, ClipboardSyncItem> = BTreeMap::new();

    for item in local.iter().chain(remote.iter()) {
        if item.kind != "text" && item.kind != "link" {
            continue;
        }
        if item.content.len() > MAX_CLIPBOARD_TEXT_BYTES {
            skipped_oversize += 1;
            continue;
        }
        let key = clipboard_dedupe_key(&item.kind, &item.content);
        if let Some(existing) = map.get_mut(&key) {
            // 若任一端置顶且另一端没有严格更新的取消置顶 HLC，则保留置顶
            existing.pinned = match item.hlc.cmp(&existing.hlc) {
                std::cmp::Ordering::Greater => item.pinned,
                std::cmp::Ordering::Less => existing.pinned,
                std::cmp::Ordering::Equal => existing.pinned || item.pinned,
            };
            if item.hlc >= existing.hlc {
                existing.hlc = item.hlc.clone();
            }
            existing.created_at_ms = existing.created_at_ms.max(item.created_at_ms);
            existing.dedupe_key = key;
        } else {
            let mut normalized = item.clone();
            normalized.dedupe_key = key.clone();
            map.insert(key, normalized);
        }
    }

    let mut out: Vec<ClipboardSyncItem> = map
        .into_iter()
        .filter(|(key, item)| !is_tombstoned(key, &item.hlc, &tombstones.clipboard))
        .map(|(_, item)| item)
        .collect();
    out.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.created_at_ms.cmp(&a.created_at_ms))
            .then_with(|| b.hlc.cmp(&a.hlc))
    });
    (out, skipped_oversize)
}

/// 清理超过指定天数的过期墓碑，返回清除的墓碑总数
pub fn gc_tombstones(set: &mut TombstoneSet, now_unix_ms: i64, max_age_days: i64) -> usize {
    let max_age_ms = max_age_days.saturating_mul(MS_PER_DAY);
    let mut removed = 0usize;
    let maps = [
        &mut set.cards,
        &mut set.items,
        &mut set.notes,
        &mut set.reminders,
        &mut set.clipboard,
    ];
    for map in maps {
        let before = map.len();
        map.retain(|_, entry| now_unix_ms.saturating_sub(entry.hlc.wall_ms) <= max_age_ms);
        removed += before.saturating_sub(map.len());
    }
    removed
}

#[cfg(test)]
#[path = "merge_tests.rs"]
mod tests;
