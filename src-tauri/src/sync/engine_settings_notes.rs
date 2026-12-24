// 共享偏好设置与随笔 Markdown 的增量同步合并
use super::engine_ctx::RoundCtx;
use super::engine_util::dav_error;
use super::engine_util::encode_json_upload;
use super::engine_util::fetch_envelope_payload;
use super::engine_util::list_local_notes;
use super::engine_util::note_id_from_key;
use super::engine_util::raw_note_meta;
use super::engine_util::StepError;
use crate::commands::load_settings_from_paths;
use crate::commands::DockSettingsData;
use crate::sync::envelope::sha256_prefixed;
use crate::sync::merge::resolve_note_sync;
use crate::sync::merge::NoteMergeOutcome;
use crate::sync::state::next_hlc;
use crate::sync::state::stable_hash;
use crate::sync::types::apply_shared_settings;
use crate::sync::types::extract_shared_settings;
use crate::sync::types::SharedSettings;
use crate::sync::types::TombstoneEntry;
use std::collections::BTreeSet;

pub(super) async fn process_settings(ctx: &mut RoundCtx<'_>) -> Result<(), StepError> {
    if !ctx.cfg.sync_shared_settings {
        return Ok(());
    }
    let settings = load_settings_from_paths(&ctx.state.paths).map_err(StepError::Fatal)?;
    let settings_value =
        serde_json::to_value(&settings).map_err(|e| StepError::Fatal(e.to_string()))?;
    let shared = extract_shared_settings(&settings_value);
    let local_hash = stable_hash(&shared).map_err(StepError::Fatal)?;
    let key = "settings/shared.json";
    let remote_meta = ctx.remote_manifest.shards.get(key).cloned();
    let base = ctx.old_state.local_base_hashes.get(key);
    let local_unchanged = base == Some(&local_hash);
    let remote_changed = remote_meta
        .as_ref()
        .is_some_and(|meta| ctx.old_state.shard_hashes.get(key) != Some(&meta.hash));
    let now_text = ctx.now_text.clone();
    match &remote_meta {
        Some(_meta) => {
            if !local_unchanged && !remote_changed {
                let hlc = next_hlc(&mut ctx.next_state);
                let (bytes, shard_meta) = encode_json_upload(
                    &shared,
                    "settings",
                    Some(hlc),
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
                ctx.next_state
                    .local_base_hashes
                    .insert(key.to_string(), local_hash);
            } else if !(local_unchanged && !remote_changed) {
                ctx.pulled_count += 1;
                let (remote_shared, remote_hlc) =
                    fetch_envelope_payload::<SharedSettings>(ctx.client, key).await?;
                let pull = if local_unchanged {
                    true
                } else if base.is_none() {
                    let mtime = std::fs::metadata(ctx.state.paths.config_dir.join("settings.json"))
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0);
                    remote_hlc.wall_ms >= mtime
                } else {
                    let local_hlc = next_hlc(&mut ctx.next_state);
                    remote_hlc >= local_hlc
                };
                if pull {
                    let mut full = serde_json::to_value(&settings)
                        .map_err(|e| StepError::Fatal(e.to_string()))?;
                    apply_shared_settings(&mut full, &remote_shared);
                    let mut current: DockSettingsData = serde_json::from_value(full)
                        .map_err(|e| StepError::Fatal(e.to_string()))?;
                    if current.sync != settings.sync {
                        // 同步配置属于本机专属字段，绝不被远端载荷覆盖
                        current.sync = settings.sync.clone();
                    }
                    let new_hash = stable_hash(&remote_shared).map_err(StepError::Fatal)?;
                    ctx.next_state
                        .local_base_hashes
                        .insert(key.to_string(), new_hash);
                    ctx.changes.settings = Some(current);
                } else {
                    let (bytes, shard_meta) = encode_json_upload(
                        &shared,
                        "settings",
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
                    ctx.next_state
                        .local_base_hashes
                        .insert(key.to_string(), local_hash);
                }
            }
        }
        None => {
            let (bytes, shard_meta) = encode_json_upload(
                &shared,
                "settings",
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
            ctx.next_state
                .local_base_hashes
                .insert(key.to_string(), local_hash);
        }
    }
    Ok(())
}

pub(super) async fn process_notes(ctx: &mut RoundCtx<'_>) -> Result<(), StepError> {
    if !ctx.cfg.sync_notes {
        return Ok(());
    }
    let local_notes = list_local_notes(&ctx.state.paths.notes_dir).map_err(StepError::Fatal)?;
    let mut note_ids: BTreeSet<String> = local_notes.keys().cloned().collect();
    for (key, meta) in &ctx.remote_manifest.shards {
        if meta.kind == "note" {
            if let Some(id) = note_id_from_key(key) {
                note_ids.insert(id.to_string());
            }
        }
    }
    let now_text = ctx.now_text.clone();
    let ts_suffix = ctx.ts_suffix.clone();
    for id in note_ids {
        let key = format!("notes/{id}.md");
        let local_content = local_notes.get(&id).cloned();
        let local_hash = local_content
            .as_deref()
            .map(|s| sha256_prefixed(s.as_bytes()));
        let remote_meta = ctx
            .remote_manifest
            .shards
            .get(&key)
            .filter(|meta| meta.kind == "note")
            .cloned();
        let base = ctx.old_state.note_base_hashes.get(&id).cloned();
        let tombstoned = match (
            ctx.tombstones.notes.get(&id).map(|entry| &entry.hlc),
            remote_meta.as_ref().map(|meta| &meta.hlc),
        ) {
            (Some(tomb), Some(remote)) => tomb > remote,
            (Some(_), None) => true,
            _ => false,
        };
        let remote_changed = remote_meta
            .as_ref()
            .is_some_and(|meta| ctx.old_state.shard_hashes.get(&key) != Some(&meta.hash));
        let outcome = if let Some(meta) = &remote_meta {
            let unchanged_both =
                local_content.is_some() && !remote_changed && base.is_some() && base == local_hash;
            if unchanged_both {
                if let Some(hash) = &local_hash {
                    ctx.next_state
                        .note_base_hashes
                        .insert(id.clone(), hash.clone());
                    ctx.next_state
                        .local_base_hashes
                        .insert(key.clone(), hash.clone());
                }
                continue;
            }
            let local_changed_only =
                local_content.is_some() && !remote_changed && base.is_some() && base != local_hash;
            if local_changed_only {
                NoteMergeOutcome::PushLocal {
                    content: local_content.clone().unwrap_or_default(),
                }
            } else if local_content.is_none()
                && (tombstoned || base.as_deref() == Some(meta.hash.as_str()))
            {
                NoteMergeOutcome::DeleteRemote
            } else {
                ctx.pulled_count += 1;
                let bytes = ctx
                    .client
                    .get_bytes(&key)
                    .await
                    .map_err(dav_error)?
                    .map(|(bytes, _)| bytes)
                    .ok_or_else(|| StepError::Fatal("远端随笔文件缺失".to_string()))?;
                if sha256_prefixed(&bytes) != meta.hash {
                    return Err(StepError::Fatal("远端随笔哈希校验失败".to_string()));
                }
                let remote_content = String::from_utf8(bytes)
                    .map_err(|_| StepError::Fatal("远端随笔不是有效 UTF-8".to_string()))?;
                resolve_note_sync(
                    base.as_deref(),
                    local_content.as_deref(),
                    Some(&remote_content),
                    &id,
                    &meta.device_id,
                    &ts_suffix,
                    tombstoned,
                )
            }
        } else if local_content.is_some() {
            resolve_note_sync(
                base.as_deref(),
                local_content.as_deref(),
                None,
                &id,
                "",
                &ts_suffix,
                tombstoned,
            )
        } else {
            NoteMergeOutcome::Noop
        };

        match outcome {
            NoteMergeOutcome::Noop => {
                if let Some(meta) = &remote_meta {
                    if local_content.is_some() {
                        let hash = local_hash.clone().unwrap_or(meta.hash.clone());
                        ctx.next_state
                            .note_base_hashes
                            .insert(id.clone(), hash.clone());
                        ctx.next_state.local_base_hashes.insert(key.clone(), hash);
                    }
                }
            }
            NoteMergeOutcome::PullRemote { content } => {
                let hash = sha256_prefixed(content.as_bytes());
                ctx.next_state
                    .note_base_hashes
                    .insert(id.clone(), hash.clone());
                ctx.next_state.local_base_hashes.insert(key.clone(), hash);
                ctx.changes.note_writes.push((id, content));
            }
            NoteMergeOutcome::PushLocal { content } => {
                let bytes = content.into_bytes();
                let hash = sha256_prefixed(&bytes);
                let meta = raw_note_meta(&bytes, &mut ctx.next_state, &now_text);
                ctx.uploads.push((key.clone(), bytes, meta.clone()));
                ctx.next_manifest.shards.insert(key.clone(), meta);
                ctx.pushed_count += 1;
                ctx.next_state.note_base_hashes.insert(id, hash.clone());
                ctx.next_state.local_base_hashes.insert(key, hash);
            }
            NoteMergeOutcome::DeleteLocal => {
                ctx.changes.note_deletes.push(id.clone());
                ctx.next_state.note_base_hashes.remove(&id);
                ctx.next_state.local_base_hashes.remove(&key);
                if remote_meta.is_some() {
                    ctx.next_manifest.shards.remove(&key);
                    ctx.remote_deletes.push(key.clone());
                }
            }
            NoteMergeOutcome::DeleteRemote => {
                let hlc = next_hlc(&mut ctx.next_state);
                ctx.tombstones.notes.insert(
                    id.clone(),
                    TombstoneEntry {
                        key: id.clone(),
                        hlc,
                        deleted_at: now_text.clone(),
                    },
                );
                ctx.tombstones_dirty = true;
                ctx.next_manifest.shards.remove(&key);
                ctx.remote_deletes.push(key.clone());
                ctx.next_state.note_base_hashes.remove(&id);
                ctx.next_state.local_base_hashes.remove(&key);
            }
            NoteMergeOutcome::ConflictCopy {
                local_content,
                conflict_id,
                conflict_title: _,
                conflict_content,
            } => {
                ctx.changes
                    .note_writes
                    .push((conflict_id.clone(), conflict_content.clone()));
                let conflict_key = format!("notes/{conflict_id}.md");
                let conflict_bytes = conflict_content.clone().into_bytes();
                let conflict_hash = sha256_prefixed(&conflict_bytes);
                let conflict_meta = raw_note_meta(&conflict_bytes, &mut ctx.next_state, &now_text);
                ctx.uploads
                    .push((conflict_key.clone(), conflict_bytes, conflict_meta.clone()));
                ctx.next_manifest
                    .shards
                    .insert(conflict_key.clone(), conflict_meta);
                ctx.next_state
                    .note_base_hashes
                    .insert(conflict_id, conflict_hash.clone());
                ctx.next_state
                    .local_base_hashes
                    .insert(conflict_key, conflict_hash);
                let local_bytes = local_content.clone().into_bytes();
                let local_hash = sha256_prefixed(&local_bytes);
                let local_meta = raw_note_meta(&local_bytes, &mut ctx.next_state, &now_text);
                ctx.uploads
                    .push((key.clone(), local_bytes, local_meta.clone()));
                ctx.next_manifest.shards.insert(key.clone(), local_meta);
                ctx.next_state
                    .note_base_hashes
                    .insert(id, local_hash.clone());
                ctx.next_state.local_base_hashes.insert(key, local_hash);
                ctx.pushed_count += 2;
                ctx.conflict_count += 1;
            }
        }
    }
    Ok(())
}
