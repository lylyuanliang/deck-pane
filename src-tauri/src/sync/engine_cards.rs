// 卡片分片同步：唯一卡绑定、布局隔离、缺失插件暂存与本地删除墓碑
use super::engine_ctx::RoundCtx;
use super::engine_util::build_local_card_shards;
use super::engine_util::extract_card_hlc;
use super::engine_util::fetch_card_payload;
use super::engine_util::refresh_unique_bindings;
use super::engine_util::remove_card_by_id;
use super::engine_util::replace_card_by_id;
use super::engine_util::stamp_card_sync;
use super::engine_util::upload_json_shard;
use super::engine_util::StepError;
use crate::sync::local;
use crate::sync::merge::merge_card_payload;
use crate::sync::merge::strip_local_layout_fields;
use crate::sync::state::next_hlc;
use crate::sync::state::stable_value_hash;
use crate::sync::types::StagedCard;
use crate::sync::types::TombstoneEntry;
use serde_json::Value;
use std::collections::BTreeSet;

pub(super) async fn process_cards(ctx: &mut RoundCtx<'_>) -> Result<(), StepError> {
    let all_local_shards = build_local_card_shards(&ctx.cards_vec, &ctx.checklist, &ctx.next_state);
    let mut card_keys: BTreeSet<String> = all_local_shards.keys().cloned().collect();
    for (key, meta) in &ctx.remote_manifest.shards {
        if meta.kind == "card" && key.starts_with("cards/") {
            card_keys.insert(key.clone());
        }
    }
    let now_text = ctx.now_text.clone();
    for key in card_keys {
        let remote_meta = ctx
            .remote_manifest
            .shards
            .get(&key)
            .filter(|meta| meta.kind == "card")
            .cloned();
        let local_info = all_local_shards.get(&key).cloned();
        let type_id = local_info
            .as_ref()
            .map(|info| info.type_id.clone())
            .or_else(|| {
                remote_meta
                    .as_ref()
                    .and_then(|meta| meta.card_type_id.clone())
            })
            .unwrap_or_default();
        if type_id.is_empty() {
            continue;
        }
        let item = ctx.checklist.iter().find(|entry| entry.type_id == type_id);
        let installed = item.map(|entry| entry.installed).unwrap_or(false);
        let syncable = item.map(|entry| entry.syncable).unwrap_or(false);
        let enabled = item.map(|entry| entry.effective_enabled).unwrap_or(false);
        let unique = item
            .map(|entry| entry.unique)
            .unwrap_or_else(|| local_info.as_ref().is_some_and(|info| info.unique));
        if !syncable {
            continue;
        }
        if let Some(meta) = remote_meta.as_ref() {
            if !installed {
                if enabled {
                    let cached = if ctx.old_state.shard_hashes.get(&key) == Some(&meta.hash) {
                        ctx.old_state
                            .staged_cards
                            .get(&key)
                            .map(|card| card.payload.clone())
                    } else {
                        None
                    };
                    let payload = match cached {
                        Some(value) => value,
                        None => {
                            ctx.pulled_count += 1;
                            fetch_card_payload(ctx.client, &key).await?
                        }
                    };
                    let card_id = payload
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let title = payload
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or(&type_id)
                        .to_string();
                    ctx.next_state.staged_cards.insert(
                        key.clone(),
                        StagedCard {
                            shard_key: key.clone(),
                            card_id,
                            card_type_id: type_id.clone(),
                            title,
                            unique,
                            source_device_id: meta.device_id.clone(),
                            updated_at: meta.updated_at.clone(),
                            payload,
                        },
                    );
                    ctx.next_state.local_base_hashes.remove(&key);
                }
                continue;
            }
        }
        if !installed || !enabled {
            continue;
        }
        let local_card = local_info.as_ref().and_then(|info| {
            ctx.cards_vec
                .iter()
                .find(|card| card.get("id").and_then(Value::as_str) == Some(info.card_id.as_str()))
                .cloned()
        });

        if let Some(tomb) = ctx.tombstones.cards.get(&key).cloned() {
            if let Some(card) = local_card.as_ref() {
                if tomb.hlc > extract_card_hlc(card) {
                    remove_card_by_id(&mut ctx.cards_vec, &local_info.as_ref().unwrap().card_id);
                    ctx.next_state
                        .unique_card_bindings
                        .remove(&local::card_unique_key(card));
                    ctx.next_state.local_base_hashes.remove(&key);
                    ctx.next_state.staged_cards.remove(&key);
                    ctx.cards_dirty = true;
                    if remote_meta.is_some() {
                        ctx.next_manifest.shards.remove(&key);
                        ctx.remote_deletes.push(key.clone());
                    }
                    continue;
                }
            } else if let Some(meta) = remote_meta.as_ref() {
                if tomb.hlc > meta.hlc {
                    ctx.next_manifest.shards.remove(&key);
                    ctx.remote_deletes.push(key.clone());
                    ctx.next_state.local_base_hashes.remove(&key);
                    ctx.next_state.staged_cards.remove(&key);
                    continue;
                }
            }
        }

        match (local_card, remote_meta) {
            (Some(local_card), Some(remote_meta)) => {
                let local_hash = stable_value_hash(&strip_local_layout_fields(&local_card));
                let local_unchanged =
                    ctx.old_state.local_base_hashes.get(&key) == Some(&local_hash);
                let remote_unchanged =
                    ctx.old_state.shard_hashes.get(&key) == Some(&remote_meta.hash);
                if local_unchanged && remote_unchanged {
                    ctx.next_state
                        .local_base_hashes
                        .insert(key.clone(), local_hash);
                    ctx.next_state.staged_cards.remove(&key);
                    continue;
                }
                if remote_unchanged && !local_unchanged {
                    let mut payload = strip_local_layout_fields(&local_card);
                    stamp_card_sync(&mut payload, &mut ctx.next_state);
                    upload_json_shard(
                        &key,
                        &payload,
                        "card",
                        Some(type_id.clone()),
                        Some(unique),
                        &mut ctx.next_state,
                        &now_text,
                        &mut ctx.next_manifest,
                        &mut ctx.uploads,
                    )
                    .map_err(StepError::Fatal)?;
                    ctx.pushed_count += 1;
                    ctx.next_state
                        .local_base_hashes
                        .insert(key.clone(), local_hash);
                    ctx.next_state.staged_cards.remove(&key);
                    continue;
                }
                ctx.pulled_count += 1;
                let remote_payload = fetch_card_payload(ctx.client, &key).await?;
                let (merged, upload_payload) = if local_unchanged {
                    let (merged, _) = merge_card_payload(
                        Some(&local_card),
                        &remote_payload,
                        &ctx.tombstones,
                        unique,
                    );
                    let upload_payload = strip_local_layout_fields(&merged);
                    (merged, upload_payload)
                } else {
                    let mut stamped_local = local_card.clone();
                    stamp_card_sync(&mut stamped_local, &mut ctx.next_state);
                    let (merged, _) = merge_card_payload(
                        Some(&stamped_local),
                        &remote_payload,
                        &ctx.tombstones,
                        unique,
                    );
                    let upload_payload = strip_local_layout_fields(&merged);
                    (merged, upload_payload)
                };
                if merged != local_card {
                    replace_card_by_id(
                        &mut ctx.cards_vec,
                        &local_info.as_ref().unwrap().card_id,
                        merged.clone(),
                    );
                    ctx.cards_dirty = true;
                }
                ctx.next_state.local_base_hashes.insert(
                    key.clone(),
                    stable_value_hash(&strip_local_layout_fields(&merged)),
                );
                ctx.next_state.staged_cards.remove(&key);
                if upload_payload != remote_payload {
                    upload_json_shard(
                        &key,
                        &upload_payload,
                        "card",
                        Some(type_id.clone()),
                        Some(unique),
                        &mut ctx.next_state,
                        &now_text,
                        &mut ctx.next_manifest,
                        &mut ctx.uploads,
                    )
                    .map_err(StepError::Fatal)?;
                    ctx.pushed_count += 1;
                }
            }
            (None, Some(_remote_meta)) => {
                if ctx.old_state.shard_hashes.contains_key(&key) {
                    let hlc = next_hlc(&mut ctx.next_state);
                    ctx.tombstones.cards.insert(
                        key.clone(),
                        TombstoneEntry {
                            key: key.clone(),
                            hlc,
                            deleted_at: now_text.clone(),
                        },
                    );
                    ctx.tombstones_dirty = true;
                    ctx.next_manifest.shards.remove(&key);
                    ctx.remote_deletes.push(key.clone());
                    ctx.next_state.local_base_hashes.remove(&key);
                    ctx.next_state.staged_cards.remove(&key);
                    continue;
                }
                ctx.pulled_count += 1;
                let remote_payload = fetch_card_payload(ctx.client, &key).await?;
                let (merged, _) =
                    merge_card_payload(None, &remote_payload, &ctx.tombstones, unique);
                let local_card = local::attach_local_layout(
                    &mut ctx.cards_vec,
                    merged,
                    type_id == "desktop-organizer",
                );
                ctx.cards_dirty = true;
                ctx.next_state.staged_cards.remove(&key);
                ctx.next_state.local_base_hashes.insert(
                    key.clone(),
                    stable_value_hash(&strip_local_layout_fields(&local_card)),
                );
                let upload_payload = strip_local_layout_fields(&local_card);
                if upload_payload != remote_payload {
                    upload_json_shard(
                        &key,
                        &upload_payload,
                        "card",
                        Some(type_id.clone()),
                        Some(unique),
                        &mut ctx.next_state,
                        &now_text,
                        &mut ctx.next_manifest,
                        &mut ctx.uploads,
                    )
                    .map_err(StepError::Fatal)?;
                    ctx.pushed_count += 1;
                }
            }
            (Some(local_card), None) => {
                let local_hash = stable_value_hash(&strip_local_layout_fields(&local_card));
                let mut payload = strip_local_layout_fields(&local_card);
                stamp_card_sync(&mut payload, &mut ctx.next_state);
                upload_json_shard(
                    &key,
                    &payload,
                    "card",
                    Some(type_id.clone()),
                    Some(unique),
                    &mut ctx.next_state,
                    &now_text,
                    &mut ctx.next_manifest,
                    &mut ctx.uploads,
                )
                .map_err(StepError::Fatal)?;
                ctx.pushed_count += 1;
                ctx.next_state
                    .local_base_hashes
                    .insert(key.clone(), local_hash);
                ctx.next_state.staged_cards.remove(&key);
            }
            (None, None) => {}
        }
    }
    ctx.card_unique_keys =
        refresh_unique_bindings(&ctx.cards_vec, &ctx.checklist, &mut ctx.next_state);
    if ctx.cards_dirty {
        ctx.changes.cards = Some(Value::Array(ctx.cards_vec.clone()));
    }
    Ok(())
}
