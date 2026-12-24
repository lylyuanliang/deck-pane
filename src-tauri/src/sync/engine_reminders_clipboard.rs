// 提醒规则/事件流水与剪贴板文本/链接的增量同步合并
use super::engine_ctx::RoundCtx;
use super::engine_util::clipboard_entity_key;
use super::engine_util::clipboard_same_content;
use super::engine_util::encode_json_upload;
use super::engine_util::fetch_envelope_payload;
use super::engine_util::reminder_entity_key;
use super::engine_util::StepError;
use crate::sync::local;
use crate::sync::merge::merge_clipboard_text;
use crate::sync::merge::merge_reminders;
use crate::sync::merge::MAX_CLIPBOARD_TEXT_BYTES;
use crate::sync::state::next_hlc;
use crate::sync::state::stable_hash;
use crate::sync::types::ClipboardSyncItem;
use crate::sync::types::ReminderSyncRecord;
use crate::sync::types::TombstoneEntry;
use std::collections::BTreeSet;

pub(super) async fn process_reminders(ctx: &mut RoundCtx<'_>) -> Result<(), StepError> {
    if !ctx.cfg.sync_reminders {
        return Ok(());
    }
    let key = "reminders/state.json";
    let now_text = ctx.now_text.clone();
    let old_reminder_keys: Vec<String> = ctx
        .old_state
        .entity_hlcs
        .keys()
        .filter(|entry| entry.starts_with("reminder:"))
        .cloned()
        .collect();
    let mut local_records = local::read_reminders_sync(
        &ctx.state.paths.db_file,
        &ctx.old_state,
        &ctx.card_unique_keys,
    )
    .map_err(StepError::Fatal)?;
    let local_before = local_records.clone();
    let local_keys: BTreeSet<String> = local_records.iter().map(reminder_entity_key).collect();
    for tracked in &old_reminder_keys {
        if !local_keys.contains(tracked) && ctx.old_state.shard_hashes.contains_key(key) {
            let cano_key = tracked.strip_prefix("reminder:").unwrap_or(tracked);
            let hlc = next_hlc(&mut ctx.next_state);
            ctx.tombstones.reminders.insert(
                cano_key.to_string(),
                TombstoneEntry {
                    key: cano_key.to_string(),
                    hlc,
                    deleted_at: now_text.clone(),
                },
            );
            ctx.tombstones_dirty = true;
        }
    }
    let local_hash = stable_hash(&local_records).map_err(StepError::Fatal)?;
    let base = ctx.old_state.local_base_hashes.get(key);
    let local_unchanged = base == Some(&local_hash);
    if base.is_some() && !local_unchanged {
        for record in &mut local_records {
            record.hlc = next_hlc(&mut ctx.next_state);
        }
    }
    let remote_meta = ctx.remote_manifest.shards.get(key).cloned();
    let remote_changed = remote_meta
        .as_ref()
        .is_some_and(|meta| ctx.old_state.shard_hashes.get(key) != Some(&meta.hash));
    if let Some(_meta) = &remote_meta {
        if remote_changed || !local_unchanged {
            ctx.pulled_count += 1;
            let (remote_records, _) =
                fetch_envelope_payload::<Vec<ReminderSyncRecord>>(ctx.client, key).await?;
            let merged = merge_reminders(
                &local_records,
                &remote_records,
                &ctx.tombstones,
                &ctx.next_state.unique_card_bindings,
            );
            let merged_json =
                serde_json::to_value(&merged).map_err(|e| StepError::Fatal(e.to_string()))?;
            let remote_json = serde_json::to_value(&remote_records)
                .map_err(|e| StepError::Fatal(e.to_string()))?;
            if merged_json != remote_json {
                let (bytes, shard_meta) = encode_json_upload(
                    &merged,
                    "reminders",
                    None,
                    &mut ctx.next_state,
                    &now_text,
                    None,
                    None,
                )
                .map_err(StepError::Fatal)?;
                ctx.uploads
                    .push((key.to_string(), bytes, shard_meta.clone()));
                ctx.next_manifest.shards.insert(key.to_string(), shard_meta);
                ctx.pushed_count += 1;
            }
            for item in &old_reminder_keys {
                ctx.next_state.entity_hlcs.remove(item);
            }
            for record in &merged {
                ctx.next_state
                    .entity_hlcs
                    .insert(reminder_entity_key(record), record.hlc.clone());
            }
            let merged_hash = stable_hash(&merged).map_err(StepError::Fatal)?;
            ctx.next_state
                .local_base_hashes
                .insert(key.to_string(), merged_hash);
            if merged != local_before {
                ctx.changes.reminders = Some(merged);
            }
        } else {
            ctx.next_state
                .local_base_hashes
                .insert(key.to_string(), local_hash);
        }
    } else if !local_records.is_empty() {
        let (bytes, shard_meta) = encode_json_upload(
            &local_records,
            "reminders",
            None,
            &mut ctx.next_state,
            &now_text,
            None,
            None,
        )
        .map_err(StepError::Fatal)?;
        ctx.uploads
            .push((key.to_string(), bytes, shard_meta.clone()));
        ctx.next_manifest.shards.insert(key.to_string(), shard_meta);
        ctx.pushed_count += 1;
        for item in &old_reminder_keys {
            ctx.next_state.entity_hlcs.remove(item);
        }
        for record in &local_records {
            ctx.next_state
                .entity_hlcs
                .insert(reminder_entity_key(record), record.hlc.clone());
        }
        ctx.next_state
            .local_base_hashes
            .insert(key.to_string(), local_hash);
    }
    Ok(())
}

pub(super) async fn process_clipboard(ctx: &mut RoundCtx<'_>) -> Result<(), StepError> {
    if !ctx.cfg.sync_clipboard_text {
        return Ok(());
    }
    let key = "clipboard/text.json";
    let now_text = ctx.now_text.clone();
    let old_clipboard_keys: Vec<String> = ctx
        .old_state
        .entity_hlcs
        .keys()
        .filter(|entry| entry.starts_with("clipboard:"))
        .cloned()
        .collect();
    let local_items = {
        let guard = ctx
            .state
            .clipboard
            .lock()
            .map_err(|_| StepError::Fatal("剪贴板存储锁已损坏".to_string()))?;
        local::read_clipboard_sync(&guard, &ctx.old_state).map_err(StepError::Fatal)?
    };
    let local_before = local_items.clone();
    let hash_items: Vec<ClipboardSyncItem> = local_items
        .iter()
        .filter(|item| item.content.len() <= MAX_CLIPBOARD_TEXT_BYTES)
        .cloned()
        .collect();
    let local_hash = stable_hash(&hash_items).map_err(StepError::Fatal)?;
    let base = ctx.old_state.local_base_hashes.get(key);
    let local_unchanged = base == Some(&local_hash);
    let mut local_items = local_items;
    if base.is_some() && !local_unchanged {
        for item in &mut local_items {
            item.hlc = next_hlc(&mut ctx.next_state);
        }
    }
    let remote_meta = ctx.remote_manifest.shards.get(key).cloned();
    let remote_changed = remote_meta
        .as_ref()
        .is_some_and(|meta| ctx.old_state.shard_hashes.get(key) != Some(&meta.hash));
    if let Some(_meta) = &remote_meta {
        if remote_changed || !local_unchanged {
            ctx.pulled_count += 1;
            let (remote_items, _) =
                fetch_envelope_payload::<Vec<ClipboardSyncItem>>(ctx.client, key).await?;
            let (merged, skipped) =
                merge_clipboard_text(&local_items, &remote_items, &ctx.tombstones);
            ctx.skipped_oversize += skipped;
            let merged_json =
                serde_json::to_value(&merged).map_err(|e| StepError::Fatal(e.to_string()))?;
            let remote_json =
                serde_json::to_value(&remote_items).map_err(|e| StepError::Fatal(e.to_string()))?;
            if merged_json != remote_json {
                let (bytes, shard_meta) = encode_json_upload(
                    &merged,
                    "clipboard",
                    None,
                    &mut ctx.next_state,
                    &now_text,
                    None,
                    None,
                )
                .map_err(StepError::Fatal)?;
                ctx.uploads
                    .push((key.to_string(), bytes, shard_meta.clone()));
                ctx.next_manifest.shards.insert(key.to_string(), shard_meta);
                ctx.pushed_count += 1;
            }
            for item in &old_clipboard_keys {
                ctx.next_state.entity_hlcs.remove(item);
            }
            for item in &merged {
                ctx.next_state
                    .entity_hlcs
                    .insert(clipboard_entity_key(item), item.hlc.clone());
            }
            let merged_hash = stable_hash(&merged).map_err(StepError::Fatal)?;
            ctx.next_state
                .local_base_hashes
                .insert(key.to_string(), merged_hash);
            if !clipboard_same_content(&local_before, &merged) {
                ctx.changes.clipboard = Some(merged);
            }
        } else {
            ctx.next_state
                .local_base_hashes
                .insert(key.to_string(), local_hash);
        }
    } else {
        let (filtered, skipped) = merge_clipboard_text(&local_items, &[], &ctx.tombstones);
        ctx.skipped_oversize += skipped;
        if !filtered.is_empty() {
            let (bytes, shard_meta) = encode_json_upload(
                &filtered,
                "clipboard",
                None,
                &mut ctx.next_state,
                &now_text,
                None,
                None,
            )
            .map_err(StepError::Fatal)?;
            ctx.uploads
                .push((key.to_string(), bytes, shard_meta.clone()));
            ctx.next_manifest.shards.insert(key.to_string(), shard_meta);
            ctx.pushed_count += 1;
            for item in &old_clipboard_keys {
                ctx.next_state.entity_hlcs.remove(item);
            }
            for item in &filtered {
                ctx.next_state
                    .entity_hlcs
                    .insert(clipboard_entity_key(item), item.hlc.clone());
            }
        }
        ctx.next_state
            .local_base_hashes
            .insert(key.to_string(), local_hash);
    }
    Ok(())
}
