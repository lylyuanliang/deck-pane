// 同步引擎内部共享类型与无状态辅助函数
use crate::commands::DockSettingsData;
use crate::sync::envelope::sha256_prefixed;
use crate::sync::envelope::unwrap_plain;
use crate::sync::envelope::wrap_plain;
use crate::sync::envelope::SyncEnvelope;
use crate::sync::local;
use crate::sync::state::next_hlc;
use crate::sync::types::ClipboardSyncItem;
use crate::sync::types::Hlc;
use crate::sync::types::ReminderSyncRecord;
use crate::sync::types::ShardMeta;
use crate::sync::types::SyncChecklistItem;
use crate::sync::types::SyncManifest;
use crate::sync::types::SyncStateFile;
use crate::sync::types::TombstoneEntry;
use crate::sync::types::TombstoneSet;
use crate::sync::webdav::WebDavClient;
use crate::sync::webdav::WebDavError;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use std::collections::btree_map::Entry;
use std::collections::BTreeMap;

pub(super) enum StepError {
    Conflict,
    Fatal(String),
}

pub(super) fn dav_error(err: WebDavError) -> StepError {
    match err {
        WebDavError::PreconditionFailed(_) => StepError::Conflict,
        other => StepError::Fatal(other.to_string()),
    }
}

#[derive(Default)]
pub(super) struct LocalChanges {
    pub cards: Option<Value>,
    pub settings: Option<DockSettingsData>,
    pub note_writes: Vec<(String, String)>,
    pub note_deletes: Vec<String>,
    pub reminders: Option<Vec<ReminderSyncRecord>>,
    pub clipboard: Option<Vec<ClipboardSyncItem>>,
}

pub(super) struct PreparedSync {
    pub next_state: SyncStateFile,
    pub uploaded_pending: TombstoneSet,
    pub changes: LocalChanges,
    pub card_unique_keys: BTreeMap<String, String>,
    pub pulled_count: usize,
    pub pushed_count: usize,
    pub conflict_count: usize,
    pub skipped_oversize: usize,
}

#[derive(Clone)]
pub(super) struct CardShardInfo {
    pub card_id: String,
    pub type_id: String,
    pub unique: bool,
}

pub(super) fn merge_pending_into(
    target: &mut TombstoneSet,
    pending: &TombstoneSet,
    dirty: &mut bool,
) {
    for (dst, src) in [
        (&mut target.cards, &pending.cards),
        (&mut target.items, &pending.items),
        (&mut target.notes, &pending.notes),
        (&mut target.reminders, &pending.reminders),
        (&mut target.clipboard, &pending.clipboard),
    ] {
        for (key, incoming) in src {
            let replace = dst
                .get(key)
                .is_none_or(|existing| incoming.hlc > existing.hlc);
            if replace {
                dst.insert(key.clone(), incoming.clone());
                *dirty = true;
            }
        }
    }
}

pub(super) fn pending_except(latest: &TombstoneSet, uploaded: &TombstoneSet) -> TombstoneSet {
    let keep = |cur: &BTreeMap<String, TombstoneEntry>,
                old: &BTreeMap<String, TombstoneEntry>|
     -> BTreeMap<String, TombstoneEntry> {
        cur.iter()
            .filter(|(key, entry)| {
                old.get(*key).is_none_or(|previous| {
                    previous.hlc != entry.hlc || previous.deleted_at != entry.deleted_at
                })
            })
            .map(|(key, entry)| (key.clone(), entry.clone()))
            .collect()
    };
    TombstoneSet {
        cards: keep(&latest.cards, &uploaded.cards),
        items: keep(&latest.items, &uploaded.items),
        notes: keep(&latest.notes, &uploaded.notes),
        reminders: keep(&latest.reminders, &uploaded.reminders),
        clipboard: keep(&latest.clipboard, &uploaded.clipboard),
    }
}

pub(super) fn build_local_card_shards(
    cards: &[Value],
    checklist: &[SyncChecklistItem],
    state: &SyncStateFile,
) -> BTreeMap<String, CardShardInfo> {
    let mut out = BTreeMap::new();
    for card in cards {
        let type_id = local::card_type_id(card);
        if type_id.is_empty() {
            continue;
        }
        let Some(card_id) = card
            .get("id")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        if card_id.is_empty()
            || card_id.contains('/')
            || card_id.contains('\\')
            || card_id.contains("..")
        {
            continue;
        }
        let item = checklist.iter().find(|entry| entry.type_id == type_id);
        let unique = item.map(|entry| entry.unique).unwrap_or(false);
        let key = if unique {
            format!("cards/unique__{type_id}.json")
        } else {
            format!("cards/card__{card_id}.json")
        };
        match out.entry(key) {
            Entry::Occupied(mut occupied) => {
                let canonical = local::card_unique_key(card);
                if state.unique_card_bindings.get(&canonical) == Some(&card_id) {
                    occupied.insert(CardShardInfo {
                        card_id,
                        type_id,
                        unique,
                    });
                }
            }
            Entry::Vacant(vacant) => {
                vacant.insert(CardShardInfo {
                    card_id,
                    type_id,
                    unique,
                });
            }
        }
    }
    out
}

pub(super) fn refresh_unique_bindings(
    cards: &[Value],
    checklist: &[SyncChecklistItem],
    state: &mut SyncStateFile,
) -> BTreeMap<String, String> {
    let mut card_keys = BTreeMap::new();
    let mut bindings = BTreeMap::new();
    for card in cards {
        let type_id = local::card_type_id(card);
        let unique = checklist
            .iter()
            .find(|entry| entry.type_id == type_id)
            .map(|entry| entry.unique)
            .unwrap_or(false);
        if !unique {
            continue;
        }
        if let Some(card_id) = card.get("id").and_then(Value::as_str) {
            let canonical = local::card_unique_key(card);
            bindings.insert(canonical.clone(), card_id.to_string());
            card_keys.insert(card_id.to_string(), canonical);
        }
    }
    state.unique_card_bindings = bindings;
    card_keys
}

pub(super) fn remove_card_by_id(cards: &mut Vec<Value>, card_id: &str) {
    cards.retain(|card| card.get("id").and_then(Value::as_str) != Some(card_id));
}

pub(super) fn replace_card_by_id(cards: &mut [Value], card_id: &str, replacement: Value) {
    if let Some(slot) = cards
        .iter_mut()
        .find(|card| card.get("id").and_then(Value::as_str) == Some(card_id))
    {
        *slot = replacement;
    }
}

pub(super) fn extract_card_hlc(card: &Value) -> Hlc {
    if let Some(hlc) = card
        .get("_syncHlc")
        .and_then(|v| serde_json::from_value::<Hlc>(v.clone()).ok())
    {
        return hlc;
    }
    let parse = |key: &str| {
        card.get(key)
            .and_then(Value::as_str)
            .and_then(|text| chrono::DateTime::parse_from_rfc3339(text.trim()).ok())
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(0)
    };
    Hlc::new(parse("updatedAt").max(parse("createdAt")), 0, "")
}

fn stamp_entry(entry: &mut Value, state: &mut SyncStateFile) {
    let hlc = next_hlc(state);
    if let Some(obj) = entry.as_object_mut() {
        if let Ok(value) = serde_json::to_value(&hlc) {
            obj.insert("_syncHlc".to_string(), value);
        }
    }
}

pub(super) fn stamp_card_sync(card: &mut Value, state: &mut SyncStateFile) {
    let top = next_hlc(state);
    if let Some(obj) = card.as_object_mut() {
        if let Ok(value) = serde_json::to_value(&top) {
            obj.insert("_syncHlc".to_string(), value.clone());
            obj.insert("_syncTitleHlc".to_string(), value);
        }
        if let Some(items) = obj.get_mut("items").and_then(Value::as_array_mut) {
            for item in items {
                stamp_entry(item, state);
            }
        }
        if let Some(todos) = obj
            .get_mut("pluginConfig")
            .and_then(|cfg| cfg.get_mut("todos"))
            .and_then(Value::as_array_mut)
        {
            for todo in todos {
                stamp_entry(todo, state);
            }
        }
    }
}

pub(super) fn encode_json_upload<T: Serialize + Clone>(
    payload: &T,
    kind: &str,
    explicit_hlc: Option<Hlc>,
    state: &mut SyncStateFile,
    now_text: &str,
    card_type_id: Option<String>,
    unique: Option<bool>,
) -> Result<(Vec<u8>, ShardMeta), String> {
    let hlc = explicit_hlc.unwrap_or_else(|| next_hlc(state));
    let env = wrap_plain(
        payload,
        hlc.clone(),
        now_text.to_string(),
        state.device_id.clone(),
    )?;
    let bytes = serde_json::to_vec_pretty(&env).map_err(|e| e.to_string())?;
    let meta = ShardMeta {
        hash: env.hash,
        size: bytes.len(),
        hlc,
        updated_at: now_text.to_string(),
        device_id: state.device_id.clone(),
        kind: kind.to_string(),
        card_type_id,
        unique,
    };
    Ok((bytes, meta))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn upload_json_shard<T: Serialize + Clone>(
    key: &str,
    payload: &T,
    kind: &str,
    card_type_id: Option<String>,
    unique: Option<bool>,
    state: &mut SyncStateFile,
    now_text: &str,
    next_manifest: &mut SyncManifest,
    uploads: &mut Vec<(String, Vec<u8>, ShardMeta)>,
) -> Result<(), String> {
    let (bytes, meta) =
        encode_json_upload(payload, kind, None, state, now_text, card_type_id, unique)?;
    uploads.push((key.to_string(), bytes, meta.clone()));
    next_manifest.shards.insert(key.to_string(), meta);
    Ok(())
}

pub(super) fn raw_note_meta(bytes: &[u8], state: &mut SyncStateFile, now_text: &str) -> ShardMeta {
    let hlc = next_hlc(state);
    ShardMeta {
        hash: sha256_prefixed(bytes),
        size: bytes.len(),
        hlc,
        updated_at: now_text.to_string(),
        device_id: state.device_id.clone(),
        kind: "note".to_string(),
        card_type_id: None,
        unique: None,
    }
}

pub(super) async fn fetch_card_payload(
    client: &WebDavClient,
    key: &str,
) -> Result<Value, StepError> {
    let (bytes, _) = client
        .get_bytes(key)
        .await
        .map_err(dav_error)?
        .ok_or_else(|| StepError::Fatal(format!("远端卡片分片缺失: {key}")))?;
    let env: SyncEnvelope<Value> = serde_json::from_slice(&bytes)
        .map_err(|e| StepError::Fatal(format!("解析远端卡片分片失败: {e}")))?;
    unwrap_plain(&env).map_err(StepError::Fatal)
}

pub(super) async fn fetch_envelope_payload<T: Serialize + DeserializeOwned + Default>(
    client: &WebDavClient,
    key: &str,
) -> Result<(T, Hlc), StepError> {
    let (bytes, _) = client
        .get_bytes(key)
        .await
        .map_err(dav_error)?
        .ok_or_else(|| StepError::Fatal(format!("远端同步分片缺失: {key}")))?;
    let env: SyncEnvelope<T> = serde_json::from_slice(&bytes)
        .map_err(|e| StepError::Fatal(format!("解析远端同步分片失败: {e}")))?;
    let payload = unwrap_plain(&env).map_err(StepError::Fatal)?;
    Ok((payload, env.hlc))
}

pub(super) fn list_local_notes(
    notes_dir: &std::path::Path,
) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    let entries = match std::fs::read_dir(notes_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(err) => return Err(format!("读取随笔目录失败: {err}")),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("md") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let valid = !stem.is_empty()
            && !stem.contains("..")
            && stem
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-');
        if !valid {
            continue;
        }
        let raw = std::fs::read_to_string(&path)
            .map_err(|e| format!("读取本地随笔失败 ({stem}): {e}"))?;
        out.insert(stem.to_string(), raw);
    }
    Ok(out)
}

pub(super) fn note_id_from_key(key: &str) -> Option<&str> {
    key.strip_prefix("notes/")?.strip_suffix(".md")
}

pub(super) fn reminder_entity_key(record: &ReminderSyncRecord) -> String {
    let producer = record
        .producer_card_unique_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&record.producer_card_id);
    format!("reminder:{producer}:{}", record.source_entry_id)
}

pub(super) fn clipboard_entity_key(item: &ClipboardSyncItem) -> String {
    format!("clipboard:{}", item.dedupe_key)
}

pub(super) fn clipboard_same_content(a: &[ClipboardSyncItem], b: &[ClipboardSyncItem]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut left: Vec<_> = a
        .iter()
        .map(|item| (item.dedupe_key.clone(), item.pinned, item.created_at_ms))
        .collect();
    let mut right: Vec<_> = b
        .iter()
        .map(|item| (item.dedupe_key.clone(), item.pinned, item.created_at_ms))
        .collect();
    left.sort();
    right.sort();
    left == right
}
