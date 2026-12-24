// 同步单轮编排：拉取 manifest/墓碑、依次合并各域并提交远端事务
use super::engine_cards::process_cards;
use super::engine_ctx::RoundCtx;
use super::engine_reminders_clipboard::process_clipboard;
use super::engine_reminders_clipboard::process_reminders;
use super::engine_settings_notes::process_notes;
use super::engine_settings_notes::process_settings;
use super::engine_util::dav_error;
use super::engine_util::merge_pending_into;
use super::engine_util::LocalChanges;
use super::engine_util::PreparedSync;
use super::engine_util::StepError;
use crate::commands::load_cards_from_paths;
use crate::commands::AppState;
use crate::sync::checklist::build_sync_checklist;
use crate::sync::engine::SyncEngine;
use crate::sync::engine::MS_PER_DAY;
use crate::sync::envelope::unwrap_plain;
use crate::sync::envelope::wrap_plain;
use crate::sync::envelope::SyncEnvelope;
use crate::sync::merge::gc_tombstones;
use crate::sync::merge::TOMBSTONE_GC_DAYS;
use crate::sync::state::ensure_device_identity;
use crate::sync::state::load_state;
use crate::sync::state::next_hlc;
use crate::sync::state::now_ms;
use crate::sync::state::now_rfc3339;
use crate::sync::types::ShardMeta;
use crate::sync::types::SyncConfig;
use crate::sync::types::SyncManifest;
use crate::sync::types::TombstoneSet;
use crate::sync::webdav::WebDavClient;

pub(super) async fn fetch_tombstones(
    client: &WebDavClient,
    manifest: &SyncManifest,
) -> Result<TombstoneSet, String> {
    if !manifest.shards.contains_key("tombstones.json") {
        return Ok(TombstoneSet::default());
    }
    let (bytes, _) = client
        .get_bytes("tombstones.json")
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "远端墓碑文件缺失".to_string())?;
    let env: SyncEnvelope<TombstoneSet> =
        serde_json::from_slice(&bytes).map_err(|e| format!("解析远端墓碑失败: {e}"))?;
    unwrap_plain(&env).map_err(|e| format!("校验远端墓碑失败: {e}"))
}

impl SyncEngine {
    pub(super) async fn execute_round(
        &self,
        state: &AppState,
        client: &WebDavClient,
        cfg: &SyncConfig,
    ) -> Result<PreparedSync, StepError> {
        let old_state = {
            let _guard = self
                .state_lock
                .lock()
                .map_err(|_| StepError::Fatal("同步状态锁已损坏".to_string()))?;
            load_state(&self.paths).map_err(StepError::Fatal)?
        };
        let mut next_state = old_state.clone();
        ensure_device_identity(&mut next_state);
        let now_text = now_rfc3339();
        let ts_suffix = chrono::Utc::now().format("%Y%m%d%H%M%S").to_string();

        let (remote_manifest, etag, was_missing) = match client.get_bytes("manifest.json").await {
            Ok(Some((bytes, etag))) => {
                let manifest: SyncManifest = serde_json::from_slice(&bytes)
                    .map_err(|e| StepError::Fatal(format!("解析远端同步清单失败: {e}")))?;
                if manifest.schema_version != 1 {
                    return Err(StepError::Fatal("远端同步清单版本不受支持".to_string()));
                }
                (manifest, etag, false)
            }
            Ok(None) => {
                client.ensure_dir_tree().await.map_err(dav_error)?;
                (SyncManifest::default(), None, true)
            }
            Err(err) => return Err(dav_error(err)),
        };
        let next_manifest = remote_manifest.clone();

        let mut tombstones = fetch_tombstones(client, &remote_manifest)
            .await
            .map_err(StepError::Fatal)?;
        let mut tombstones_dirty = was_missing;
        merge_pending_into(
            &mut tombstones,
            &old_state.pending_tombstones,
            &mut tombstones_dirty,
        );
        if now_ms().saturating_sub(old_state.last_gc_at_ms) >= MS_PER_DAY {
            if gc_tombstones(&mut tombstones, now_ms(), TOMBSTONE_GC_DAYS) > 0 {
                tombstones_dirty = true;
            }
            next_state.last_gc_at_ms = now_ms();
        }

        let plugins = state
            .plugins
            .lock()
            .map_err(|_| StepError::Fatal("插件状态锁已损坏".to_string()))?
            .clone();
        let checklist = build_sync_checklist(&plugins, Some(&remote_manifest), &cfg.card_overrides);
        let cards_value = load_cards_from_paths(&state.paths).map_err(StepError::Fatal)?;
        let cards_vec = cards_value.as_array().cloned().unwrap_or_default();

        let mut ctx = RoundCtx {
            client,
            state,
            cfg,
            old_state,
            next_state,
            remote_manifest,
            next_manifest,
            tombstones,
            tombstones_dirty,
            checklist,
            now_text,
            uploads: Vec::new(),
            remote_deletes: Vec::new(),
            changes: LocalChanges::default(),
            pulled_count: 0,
            pushed_count: 0,
            conflict_count: 0,
            skipped_oversize: 0,
            ts_suffix,
            cards_vec,
            cards_dirty: false,
            card_unique_keys: Default::default(),
        };

        process_cards(&mut ctx).await?;
        process_settings(&mut ctx).await?;
        process_notes(&mut ctx).await?;
        process_reminders(&mut ctx).await?;
        process_clipboard(&mut ctx).await?;
        finalize_round(ctx, etag, was_missing).await
    }
}

async fn finalize_round(
    mut ctx: RoundCtx<'_>,
    etag: Option<String>,
    was_missing: bool,
) -> Result<PreparedSync, StepError> {
    let tombstones_env = wrap_plain(
        &ctx.tombstones,
        next_hlc(&mut ctx.next_state),
        ctx.now_text.clone(),
        ctx.next_state.device_id.clone(),
    )
    .map_err(StepError::Fatal)?;
    let tombstones_bytes =
        serde_json::to_vec_pretty(&tombstones_env).map_err(|e| StepError::Fatal(e.to_string()))?;
    let tombstones_meta = ShardMeta {
        hash: tombstones_env.hash.clone(),
        size: tombstones_bytes.len(),
        hlc: tombstones_env.hlc.clone(),
        updated_at: ctx.now_text.clone(),
        device_id: ctx.next_state.device_id.clone(),
        kind: "tombstones".to_string(),
        card_type_id: None,
        unique: None,
    };
    let remote_tomb_meta = ctx.remote_manifest.shards.get("tombstones.json");
    let need_tombstones_upload = ctx.tombstones_dirty
        || remote_tomb_meta.is_none()
        || remote_tomb_meta.map(|m| m.hash.as_str()) != Some(tombstones_env.hash.as_str());
    if need_tombstones_upload {
        ctx.uploads.push((
            "tombstones.json".to_string(),
            tombstones_bytes,
            tombstones_meta.clone(),
        ));
        ctx.next_manifest
            .shards
            .insert("tombstones.json".to_string(), tombstones_meta);
    }

    // 先上传发生变化的业务分片与墓碑，再以 manifest.json 作为事务提交点
    for (key, bytes, _meta) in &ctx.uploads {
        let content_type = if key.ends_with(".md") {
            "text/markdown; charset=utf-8"
        } else {
            "application/json"
        };
        ctx.client
            .put_bytes(key, bytes, content_type, None)
            .await
            .map_err(dav_error)?;
    }

    let needs_manifest = was_missing || !ctx.uploads.is_empty() || !ctx.remote_deletes.is_empty();
    let mut final_etag = etag;
    if needs_manifest {
        if final_etag.is_none() && !was_missing {
            // 服务端不支持 ETag 时，写前再 GET 一次校验 revision 是否变化
            let latest = ctx
                .client
                .get_bytes("manifest.json")
                .await
                .map_err(dav_error)?;
            let Some((bytes, _)) = latest else {
                return Err(StepError::Conflict);
            };
            let latest_manifest: SyncManifest = serde_json::from_slice(&bytes)
                .map_err(|e| StepError::Fatal(format!("解析远端同步清单失败: {e}")))?;
            if latest_manifest.revision != ctx.remote_manifest.revision {
                return Err(StepError::Conflict);
            }
        }
        ctx.next_manifest.revision = ctx.remote_manifest.revision.saturating_add(1);
        ctx.next_manifest.hlc = next_hlc(&mut ctx.next_state);
        ctx.next_manifest.updated_at = ctx.now_text.clone();
        let manifest_bytes = serde_json::to_vec_pretty(&ctx.next_manifest)
            .map_err(|e| StepError::Fatal(e.to_string()))?;
        let manifest_etag = ctx
            .client
            .put_bytes(
                "manifest.json",
                &manifest_bytes,
                "application/json",
                final_etag.as_deref(),
            )
            .await
            .map_err(dav_error)?;
        final_etag = manifest_etag;
    }
    for key in &ctx.remote_deletes {
        if !ctx.next_manifest.shards.contains_key(key) {
            let _ = ctx.client.delete(key).await;
        }
    }

    ctx.next_state.manifest_etag = final_etag;
    ctx.next_state.manifest_revision = ctx.next_manifest.revision;
    ctx.next_state.shard_hashes = ctx
        .next_manifest
        .shards
        .iter()
        .map(|(key, meta)| (key.clone(), meta.hash.clone()))
        .collect();
    ctx.next_state.pending_tombstones = TombstoneSet::default();
    Ok(PreparedSync {
        next_state: ctx.next_state,
        uploaded_pending: ctx.old_state.pending_tombstones,
        changes: ctx.changes,
        card_unique_keys: ctx.card_unique_keys,
        pulled_count: ctx.pulled_count,
        pushed_count: ctx.pushed_count,
        conflict_count: ctx.conflict_count,
        skipped_oversize: ctx.skipped_oversize,
    })
}
