// 同步单轮上下文：汇聚清单、墓碑、上传队列与本地变更计划
use super::engine_util::LocalChanges;
use crate::commands::AppState;
use crate::sync::types::ShardMeta;
use crate::sync::types::SyncChecklistItem;
use crate::sync::types::SyncConfig;
use crate::sync::types::SyncManifest;
use crate::sync::types::SyncStateFile;
use crate::sync::types::TombstoneSet;
use crate::sync::webdav::WebDavClient;
use serde_json::Value;
use std::collections::BTreeMap;

pub(super) struct RoundCtx<'a> {
    pub client: &'a WebDavClient,
    pub state: &'a AppState,
    pub cfg: &'a SyncConfig,
    pub old_state: SyncStateFile,
    pub next_state: SyncStateFile,
    pub remote_manifest: SyncManifest,
    pub next_manifest: SyncManifest,
    pub tombstones: TombstoneSet,
    pub tombstones_dirty: bool,
    pub checklist: Vec<SyncChecklistItem>,
    pub now_text: String,
    pub uploads: Vec<(String, Vec<u8>, ShardMeta)>,
    pub remote_deletes: Vec<String>,
    pub changes: LocalChanges,
    pub pulled_count: usize,
    pub pushed_count: usize,
    pub conflict_count: usize,
    pub skipped_oversize: usize,
    pub ts_suffix: String,
    pub cards_vec: Vec<Value>,
    pub cards_dirty: bool,
    pub card_unique_keys: BTreeMap<String, String>,
}
