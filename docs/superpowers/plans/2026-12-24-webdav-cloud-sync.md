# Deck Pane WebDAV 云同步（一期）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 Deck Pane 实现基于 WebDAV 的第一期分层分片云同步系统，覆盖非高敏卡片内容、随笔 Markdown 原文、提醒规则、剪贴板文本/链接历史（无单独同步上限、保留本地配额防误删）与跨机安全偏好，并提供基于 manifest 动态汇总的卡片同步勾选清单、缺失插件静默暂存列表以及预留的 E2EE 加密信封。

**Architecture:** 后端新增 `src-tauri/src/sync/` 子模块，以 `manifest.json` + `ETag`/`If-Match` 乐观锁驱动按域增量同步（`cards/`、`notes/`、`reminders/`、`clipboard/`、`settings/`、`tombstones.json`），所有 JSON 分片封装在统一 `SyncEnvelope` 中（一期 `enc: "none"`）。凭据通过复用 DPAPI 的 `sync_secrets.enc` 独立保存，不污染 `VaultCard` 也不受 `core:vault` 隐私锁阻塞。前端新增独立 `src/shared/syncIpc.ts` 与 `src/components/SyncSettingsPanel.tsx`，接入 `SettingsApp.tsx` 与 `CardGalleryModal.tsx`。

**Tech Stack:** Rust 2021 / Tauri 2 / `reqwest 0.12`（`native-tls`）/ `sha2 0.10` / `serde` / `tokio` / Windows DPAPI；React 19 / TypeScript 5.7 / Tailwind CSS v4 / Vitest / Testing Library。

## Global Constraints

- 参考设计规格书：`docs/superpowers/specs/2026-12-24-webdav-cloud-sync-design.md`。
- 遵守 `AGENTS.md`：所有新建 `.rs` / `.ts` / `.tsx` 业务文件控制在 **600 行以内**；禁止向 `SettingsApp.tsx` 等超标文件堆叠大段逻辑，只做极简接线。
- **零依赖膨胀**：不新增 Cargo/npm 第三方依赖，完全复用 `reqwest`、`sha2`、`serde_json`、`chrono`、`tokio` 与 `vault.rs::dpapi_protect/unprotect`。
- **安全红线**：WebDAV 密码与 `Authorization` 头绝不写入 `settings.json`、日志、错误文本或测试明文断言；涉及 `unsafe` 必须紧邻补写中文 `// SAFETY:` 注释。
- **前端样式红线**：统一使用 `td-surface`、`td-surface-item`、`td-border-soft`、`--td-*` CSS 变量；禁止 `backdrop-blur-xl/2xl`；模态弹窗根节点声明 `data-hit-region="modal"`。
- **注释语言**：代码注释默认使用中文。
- **Git 提交规约**：未获用户明确要求前**禁止擅自执行 `git commit`**；各任务完成后的验证检查保持工作区干净、`git diff --check` 通过。

---

## 文件结构总览

### 新建文件
- `src-tauri/src/sync/mod.rs` — 同步模块入口与公共符号重导出
- `src-tauri/src/sync/types.rs` — `SyncConfig`、`SyncStatus`、`Hlc`、`Manifest`、`TombstoneSet`、`StagedCard`、`SyncChecklistItem`、`SharedSettings`
- `src-tauri/src/sync/envelope.rs` — 统一分片信封 `SyncEnvelope`（预留 E2EE）、SHA-256 摘要与校验
- `src-tauri/src/sync/secrets.rs` — `sync_secrets.enc` DPAPI 加密读写与 `Debug` 脱敏
- `src-tauri/src/sync/webdav.rs` — 轻量 WebDAV HTTP 客户端（`MKCOL` / `HEAD` / `GET` / `PUT` / `DELETE`、`ETag` / `If-Match`、429/5xx 退避、错误脱敏）
- `src-tauri/src/sync/checklist.rs` — 动态默认同步清单计算（核心卡 + 插件 manifest + 云端已知卡 + `cardOverrides`）
- `src-tauri/src/sync/merge.rs` — 纯函数合并引擎（唯一卡归并、非唯一卡独立、未知字段透传、随笔冲突副本、提醒重映射、剪贴板去重/本地淘汰不写墓碑、90 天墓碑 GC）
- `src-tauri/src/sync/engine.rs` — 同步编排器（互斥防重入、Pull→Merge→Push、`If-Match` 重试、启动延迟、变更防抖、失败退避、落盘与事件广播）
- `src-tauri/src/commands/sync.rs` — Tauri IPC 命令集合
- `src/shared/syncIpc.ts` — 前端同步类型定义与 IPC 封装
- `src/components/SyncSettingsPanel.tsx` — 设置页「云同步」独立面板
- `src/__tests__/SyncSettingsPanel.test.tsx` — 前端同步面板组件测试

### 最小修改文件
- `src-tauri/src/plugins/manifest.rs` — `CardTypeContribution` 新增可选 `sync: Option<CardSyncSpec>`
- `src-tauri/src/commands/mod.rs` — `DockSettingsData` 新增 `#[serde(default)] pub sync: crate::sync::SyncConfig`；`AppState` 新增 `sync: Arc<crate::sync::SyncEngine>`
- `src-tauri/src/commands/workspace.rs` — `save_settings_to_paths` / `save_cards_to_paths` 等写盘后通知同步引擎防抖调度（仅 1 行 `mark_dirty`）
- `src-tauri/src/storage/maintenance.rs` — 盘点报告将 `sync_secrets.enc` 纳入受保护项，防止误删
- `src-tauri/src/lib.rs` — 声明 `pub mod sync;`、装配 `SyncEngine`、注册 `sync_*` 命令、启动延迟 8 秒触发一次静默同步
- `bundled-plugins/builtin.todo/manifest.json` — 为 `todo-list` / `reminder-board` 补 `sync: { syncable: true, defaultEnabled: true }`
- `bundled-plugins/builtin.desktop-organizer/manifest.json` — 补 `sync: { syncable: true, defaultEnabled: false }`
- `bundled-plugins/builtin.ai/manifest.json` — 补 `sync: { syncable: false, defaultEnabled: false }`
- `bundled-plugins/builtin.themes/manifest.json` — 为 `desktop-clock` 补 `sync: { syncable: false }`
- `src/shared/types.ts` — `DockSettings` 补可选 `sync?: SyncConfig`、`CardTypeContribution` 补可选 `sync?: CardSyncSpec`
- `src/windows/SettingsApp.tsx` — 导航增加 `"sync"`（云同步）页签并挂载 `<SyncSettingsPanel />`
- `src/components/CardGalleryModal.tsx` — 顶部新增轻量暂存卡片提示条幅（点击跳转设置页云同步）

---

### Task 1: Manifest 扩展、同步类型模型与统一信封（`types.rs` / `envelope.rs`）

**Files:**
- Modify: `src-tauri/src/plugins/manifest.rs`
- Create: `src-tauri/src/sync/mod.rs`
- Create: `src-tauri/src/sync/types.rs`
- Create: `src-tauri/src/sync/envelope.rs`
- Modify: `src-tauri/src/lib.rs`（仅加 `pub mod sync;`）

**Interfaces:**
- Produces:
  - `CardSyncSpec { pub syncable: Option<bool>, pub default_enabled: Option<bool> }`
  - `Hlc { pub wall_ms: i64, pub counter: u32, pub device_id: String }` + `tick(&mut self, now_ms: i64)` + `observe(&mut self, remote: &Hlc, now_ms: i64)` + `Ord`
  - `SyncConfig` / `SyncStatus` / `SyncManifest` / `ShardMeta` / `TombstoneSet` / `TombstoneEntry` / `StagedCard` / `SyncChecklistItem` / `SyncStateFile` / `SharedSettings`
  - `SyncEnvelope<T> { pub schema_version: u32, pub enc: String, pub kdf: Option<String>, pub salt_b64: Option<String>, pub nonce_b64: Option<String>, pub hash: String, pub hlc: Hlc, pub updated_at: String, pub device_id: String, pub payload: Option<T>, pub ciphertext_b64: Option<String> }`
  - `envelope::wrap_plain<T: Serialize>(payload: &T, hlc: Hlc, updated_at: String, device_id: String) -> Result<SyncEnvelope<T>, String>`
  - `envelope::unwrap_plain<T: DeserializeOwned>(env: &SyncEnvelope<T>) -> Result<T, String>`
  - `envelope::sha256_prefixed(bytes: &[u8]) -> String`

- [x] **Step 1: 在 `envelope.rs` 写失败单测（含 HLC 排序、信封往返、非法 `enc` 拒绝、篡改哈希拒绝）**

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use serde::{Deserialize, Serialize};

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    struct Sample {
        text: String,
    }

    #[test]
    fn hlc_ticks_and_observes_deterministically() {
        let mut a = Hlc::new(1000, 0, "dev_a");
        a.tick(1000);
        assert_eq!(a.wall_ms, 1000);
        assert_eq!(a.counter, 1);

        let remote = Hlc::new(2000, 5, "dev_b");
        a.observe(&remote, 1500);
        assert_eq!(a.wall_ms, 2000);
        assert_eq!(a.counter, 6);
        assert!(a > remote);
    }

    #[test]
    fn envelope_roundtrip_and_rejects_unsupported_enc_or_bad_hash() {
        let hlc = Hlc::new(1000, 1, "dev_a");
        let env = wrap_plain(
            &Sample { text: "你好".into() },
            hlc,
            "2026-12-24T06:20:00Z".into(),
            "dev_a".into(),
        )
        .unwrap();
        assert_eq!(env.enc, "none");
        assert!(env.hash.starts_with("sha256:"));
        assert_eq!(unwrap_plain(&env).unwrap().text, "你好");

        let mut bad_enc = env.clone();
        bad_enc.enc = "aes-256-gcm".into();
        assert!(unwrap_plain(&bad_enc).unwrap_err().contains("加密"));

        let mut tampered = env;
        tampered.payload = Some(Sample { text: "篡改".into() });
        assert!(unwrap_plain(&tampered).unwrap_err().contains("哈希"));
    }
}
```

- [x] **Step 2: 运行测试验证失败**

Run: `cargo test --manifest-path src-tauri/Cargo.toml sync::envelope`
Expected: FAIL（模块尚不存在）。

- [x] **Step 3: 实现 `manifest.rs` 扩展、`sync/mod.rs`、`sync/types.rs`、`sync/envelope.rs` 并在 `lib.rs` 导出 `pub mod sync;`**

要点：
- `CardTypeContribution` 新增 `#[serde(default, skip_serializing_if = "Option::is_none")] pub sync: Option<CardSyncSpec>`。
- `SyncConfig` 默认值：`enabled: false`、`remote_base_path: "/deck-pane-sync/v1"`、`poll_interval_minutes: 0`、`sync_notes: true`、`sync_reminders: true`、`sync_clipboard_text: false`、`sync_shared_settings: true`、`card_overrides: BTreeMap::new()`。
- `SyncEnvelope::unwrap_plain` 检查 `schema_version == 1`、`enc == "none"`、`payload.is_some()` 以及规范化 `serde_json::to_vec` 的 SHA-256 与 `hash` 一致。
- `SharedSettings` 白名单提取/应用函数严格对齐 Spec §4.3，绝不触碰 `customDataDir` / `autostart` / `themeId` / `privacy` / `ingressPort` / `sync` 等本机专属字段。

- [x] **Step 4: 运行测试验证通过**

Run: `cargo test --manifest-path src-tauri/Cargo.toml sync:: && cargo test --manifest-path src-tauri/Cargo.toml plugins::manifest`
Expected: PASS。

---

### Task 2: WebDAV 凭据 DPAPI 独立存储（`secrets.rs`）

**Files:**
- Create: `src-tauri/src/sync/secrets.rs`
- Modify: `src-tauri/src/storage/maintenance.rs`（`scan_storage_usage` 受保护区新增 `sync-secrets`）

**Interfaces:**
- Produces:
  - `SyncSecretsStore::new(path: PathBuf) -> Self`
  - `SyncSecretsStore::set_password(&self, password: &str) -> Result<(), String>`
  - `SyncSecretsStore::get_password(&self) -> Result<Option<String>, String>`
  - `SyncSecretsStore::has_password(&self) -> bool`
  - `SyncSecretsStore::clear(&self) -> Result<(), String>`
  - `impl fmt::Debug for SyncSecretsStore`（仅打印路径与 `configured: bool`，严禁输出密码）

- [x] **Step 1: 在 `secrets.rs` 编写失败单测**

覆盖：保存/读取/清空幂等、空字符串拒绝、`Debug` 输出严禁包含测试密码字样。

- [x] **Step 2: 运行测试验证失败**

Run: `cargo test --manifest-path src-tauri/Cargo.toml sync::secrets`
Expected: FAIL。

- [x] **Step 3: 参照 `src-tauri/src/ai/secrets.rs` 实现 `SyncSecretsStore`**

要点：复用 `crate::storage::vault::{dpapi_protect, dpapi_unprotect}`；原子写 `.tmp` 后 `rename` 覆盖；文件位置统一为 `paths.root.join("sync_secrets.enc")`。

- [x] **Step 4: 在 `storage/maintenance.rs` 的受保护列表增加 `sync-secrets` 项，运行测试验证**

Run: `cargo test --manifest-path src-tauri/Cargo.toml sync::secrets && cargo test --manifest-path src-tauri/Cargo.toml storage::maintenance`
Expected: PASS。

---

### Task 3: 轻量 WebDAV 客户端与 Mock HTTP 单测（`webdav.rs`）

**Files:**
- Create: `src-tauri/src/sync/webdav.rs`

**Interfaces:**
- Produces:
  - `WebDavClient::new(endpoint_url: &str, base_path: &str, username: &str, password: &str) -> Result<Self, String>`
  - `WebDavClient::ensure_dir_tree(&self) -> Result<(), String>`（依次 `MKCOL` 根目录及 `settings`/`cards`/`notes`/`reminders`/`clipboard`，忽略 `201`/`405`/`301`）
  - `WebDavClient::get_bytes(&self, rel_path: &str) -> Result<Option<(Vec<u8>, Option<String>)>, WebDavError>`（返回内容与 `ETag`；404 返回 `Ok(None)`）
  - `WebDavClient::put_bytes(&self, rel_path: &str, bytes: &[u8], content_type: &str, if_match: Option<&str>) -> Result<Option<String>, WebDavError>`（返回新 `ETag`；412/409 映射为 `WebDavError::PreconditionFailed`）
  - `WebDavClient::delete(&self, rel_path: &str) -> Result<(), WebDavError>`（404 视为幂等成功）
  - `WebDavClient::test_connection(&self) -> Result<(), WebDavError>`（执行 `ensure_dir_tree` + 轻量 `HEAD`/`GET` 探测，校验读写鉴权）
  - `sanitize_error_message(raw: &str, password: &str) -> String`（脱敏密码与 Basic Auth 串）

- [x] **Step 1: 在 `webdav.rs` 编写基于 `tokio::net::TcpListener` 的本地 Mock HTTP 单测**

覆盖：
- `ensure_dir_tree` 对 `201`/`405` 均视为成功；
- `get_bytes` 返回 `ETag`，404 返回 `Ok(None)`；
- `put_bytes` 发送 `If-Match` 头，服务端返回 `412` 时正确返回 `WebDavError::PreconditionFailed`；
- `401` / `429` / `500` 错误信息经脱敏后严禁包含传入的测试密码；
- 拒绝非法 URL（非 `http`/`https` 或包含嵌入凭据 `user:pass@host`）。

- [x] **Step 2: 运行测试验证失败**

Run: `cargo test --manifest-path src-tauri/Cargo.toml sync::webdav`
Expected: FAIL。

- [x] **Step 3: 实现 `WebDavClient`**

要点：
- 使用 `reqwest::Client::builder().timeout(Duration::from_secs(20)).build()`（走既有 `native-tls`）。
- 路径拼接严格校验不含 `..` 段与反斜杠。
- 对 `429`/`502`/`503`/`504` 做最多 2 次短退避重试（`300ms` / `900ms`）。
- `Debug` 实现严禁打印 `password`。

- [x] **Step 4: 运行测试验证通过**

Run: `cargo test --manifest-path src-tauri/Cargo.toml sync::webdav`
Expected: PASS。

---

### Task 4: 动态默认同步清单计算器（`checklist.rs`）

**Files:**
- Create: `src-tauri/src/sync/checklist.rs`
- Modify: `bundled-plugins/builtin.todo/manifest.json`
- Modify: `bundled-plugins/builtin.desktop-organizer/manifest.json`
- Modify: `bundled-plugins/builtin.ai/manifest.json`
- Modify: `bundled-plugins/builtin.themes/manifest.json`

**Interfaces:**
- Produces:
  - `build_sync_checklist(plugins: &[LoadedPlugin], manifest: Option<&SyncManifest>, overrides: &BTreeMap<String, bool>) -> Vec<SyncChecklistItem>`
  - `is_card_type_sync_enabled(type_id: &str, checklist: &[SyncChecklistItem]) -> bool`
  - `canonical_card_key(kind: &str, plugin_type_id: Option<&str>) -> String`（与前端 `uniqueCardKey` 规则一致：有 `pluginTypeId` 返回 `plugin:<typeId>`；`kind == "mail"` 返回 `plugin:mail`；其余返回 `kind:<kind>`）

- [x] **Step 1: 在 `checklist.rs` 编写失败单测**

覆盖：
- `vault`、`mail`（`privacy: true`）、`folder_mirror`（废弃）、`desktop-clock`（`syncable: false`）全部不可勾选（`syncable: false`, `effective_enabled: false`，即使 `overrides` 强写 `true` 也拒绝）；
- `container`、`notes`、`todo-list`、`reminder-board` 默认勾选；
- `desktop-organizer` 可勾选但默认不勾选；
- 未声明 `sync` 的第三方非私密插件可勾选、默认不勾选，一旦 `overrides` 设 `true` 即生效；
- 云端 `manifest` 中存在但本机未安装的卡片类型仍出现在清单中，`installed: false`。

- [x] **Step 2: 运行测试验证失败**

Run: `cargo test --manifest-path src-tauri/Cargo.toml sync::checklist`
Expected: FAIL。

- [x] **Step 3: 实现 `checklist.rs` 并补全 4 个内置插件 manifest 的 `sync` 字段**

- [x] **Step 4: 运行测试验证通过**

Run: `cargo test --manifest-path src-tauri/Cargo.toml sync::checklist && cargo test --manifest-path src-tauri/Cargo.toml plugins::`
Expected: PASS。

---

### Task 5: 纯函数合并引擎（`merge.rs`）

**Files:**
- Create: `src-tauri/src/sync/merge.rs`

**Interfaces:**
- Produces:
  - `CARD_LAYOUT_LOCAL_FIELDS: &[&str]`（`desktopLayout`、`desktopLayoutsByViewport`、`hidden`、`collapsed`、`hiddenInDrawer`、`drawerOrder`）
  - `strip_local_layout_fields(card: &Value) -> Value`
  - `merge_card_payload(local: Option<&Value>, remote: &Value, tombstones: &TombstoneSet, is_unique: bool) -> (Value, bool)`（保留本机布局与远端/本地未知字段；`items` 与 `pluginConfig.todos` 按 `id` 做 HLC+LWW + 墓碑合并）
  - `resolve_note_sync(base_hash: Option<&str>, local_content: Option<&str>, remote_content: Option<&str>, note_id: &str, remote_device: &str, ts: &str) -> NoteMergeOutcome`（`Noop` / `PullRemote` / `PushLocal` / `DeleteLocal` / `ConflictCopy { conflict_id, conflict_content }`）
  - `merge_reminders(local: &[ReminderSyncRecord], remote: &[ReminderSyncRecord], tombstones: &TombstoneSet, unique_bindings: &BTreeMap<String, String>) -> Vec<ReminderSyncRecord>`（含 `producer_card_id` 重映射与 `done`/`skip` 流水并集）
  - `merge_clipboard_text(local: &[ClipboardSyncItem], remote: &[ClipboardSyncItem], tombstones: &TombstoneSet) -> (Vec<ClipboardSyncItem>, usize)`（按 `sha256(kind + "\n" + content)` 去重，跳过图片与 >256 KB 单条，返回跳过计数；**纯函数绝不因配额生成删除墓碑**）
  - `gc_tombstones(set: &mut TombstoneSet, now_unix_ms: i64, max_age_days: i64) -> usize`

- [x] **Step 1: 在 `merge.rs` 编写全场景失败单测**

覆盖：
1. 唯一卡双机不同 `card.id` 归并，且保留本机 `desktopLayout` 与 `card.id`；
2. 非唯一卡 `items` 条目级合并（A 加微信、B 加钉钉 → 合并后两条都在），删除墓碑可防复活、更新 HLC 可复活；
3. 未知 `pluginConfig` 字段透传不丢失；
4. 随笔单端修改直接同步，双端相对 `base_hash` 均修改生成 `ConflictCopy`（文件名与标题带设备短 ID）；
5. 提醒 `producer_card_id` 按 `unique_bindings` 重映射到本机 `card.id`；
6. 剪贴板按内容哈希去重、跳过 >256 KB 文本并计数、排除 `image`、无删墓碑副作用；
7. 90 天墓碑 GC 保留未过期项、清除过期项。

- [x] **Step 2: 运行测试验证失败**

Run: `cargo test --manifest-path src-tauri/Cargo.toml sync::merge`
Expected: FAIL。

- [x] **Step 3: 实现 `merge.rs`（确保纯函数无 IO，便于测试且控制在 550 行以内）**

- [x] **Step 4: 运行测试验证通过**

Run: `cargo test --manifest-path src-tauri/Cargo.toml sync::merge`
Expected: PASS。

---

### Task 6: 同步编排引擎与本地落盘接线（`engine.rs` / `commands/sync.rs` / `lib.rs`）

**Files:**
- Create: `src-tauri/src/sync/engine.rs`
- Create: `src-tauri/src/commands/sync.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/commands/workspace.rs`
- Modify: `src-tauri/src/storage/maintenance.rs`（保护 `sync_state.json`）
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Produces:
  - `SyncEngine`（持有 `paths: DataPaths`、状态锁 `Mutex<SyncStatus>`、同步互斥锁 `tokio::sync::Mutex<()>`、防抖唤醒 `tokio::sync::Notify`、`dirty: AtomicBool`、`backoff_step: AtomicU32`）
  - `SyncEngine::mark_dirty(&self)`（异步防抖 5 秒后触发增量推送）
  - `SyncEngine::run_sync_now(&self, app: &AppHandle) -> Result<SyncStatus, String>`
  - `SyncEngine::delete_remote_card(&self, app: &AppHandle, shard_key: &str) -> Result<SyncStatus, String>`
  - `SyncEngine::status(&self) -> SyncStatus`
  - Tauri 命令：`sync_get_config`、`sync_save_config`、`sync_clear_credentials`、`sync_test_connection`、`sync_get_status`、`sync_run_now`、`sync_get_checklist`、`sync_delete_remote_card`

- [x] **Step 1: 在 `engine.rs` 编写集成单测（本地 Mock WebDAV + 临时 `DataPaths`）**

覆盖：
- 首次初始化自动 `MKCOL` 并上传 `manifest.json` 与启用分片；
- 模拟第二台设备（独立 `DataPaths`）拉取合并后：唯一卡合并为 1 张、未安装插件卡进入 `stagedCards` 且**未**写进本地桌面且**未**从远端删除；
- 并发 `412 Precondition Failed` 触发重拉重合并重试并最终成功；
- 模拟错误密码 `401` 时返回脱敏错误并记录退避状态。

- [x] **Step 2: 运行测试验证失败**

Run: `cargo test --manifest-path src-tauri/Cargo.toml sync::engine`
Expected: FAIL。

- [x] **Step 3: 实现 `engine.rs` 与 `commands/sync.rs`，并在 `commands/mod.rs`、`commands/workspace.rs`、`lib.rs` 极简接线**

要点：
- `AppState` 挂载 `pub sync: Arc<SyncEngine>`；
- `lib.rs` 在 `setup` 中启动后台任务：延迟 8 秒若 `sync.enabled` 则触发一次静默同步，并监听防抖 `Notify` 与可选定时轮询（`poll_interval_minutes > 0`）；
- `commands/workspace.rs` 在保存 `cards.json` / `settings.json` 成功后调用 `state.sync.mark_dirty()`；
- `run_sync_now` 落地本地变更后广播对应 `state:cards-updated` / `state:notes-updated` / `state:reminders-updated` / `state:clipboard-updated` / `state:settings-updated` / `state:sync-updated`。

- [x] **Step 4: 运行全量后端验证**

Run: `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path src-tauri/Cargo.toml`
Expected: 全部 PASS，零 clippy 警告。

---

### Task 7: 前端 IPC、设置页「云同步」面板与画廊提示

**Files:**
- Modify: `src/shared/types.ts`
- Create: `src/shared/syncIpc.ts`
- Create: `src/components/SyncSettingsPanel.tsx`
- Modify: `src/windows/SettingsApp.tsx`
- Modify: `src/components/CardGalleryModal.tsx`
- Create: `src/__tests__/SyncSettingsPanel.test.tsx`

**Interfaces:**
- Consumes: Task 6 注册的 8 个 `sync_*` 命令与 `state:sync-updated` 事件
- Produces:
  - `src/shared/syncIpc.ts` 导出全部同步 TS 类型与 `syncGetConfig` / `syncSaveConfig` / `syncClearCredentials` / `syncTestConnection` / `syncGetStatus` / `syncRunNow` / `syncGetChecklist` / `syncDeleteRemoteCard`
  - `<SyncSettingsPanel />` 独立设置页签组件

- [x] **Step 1: 编写 `src/__tests__/SyncSettingsPanel.test.tsx` 失败测试**

覆盖：
- 加载配置与动态清单并正确渲染（硬排除项置灰禁用、已勾选/默认项状态清晰）；
- 保存配置时密码输入框留空则不传 `password` 覆写已存凭据；
- 切换卡片类型勾选框触发 `syncSaveConfig` 并更新 `cardOverrides`；
- 开启剪贴板文本同步时显示隐私风险提示；
- 当 `stagedCards` 非空时展示「缺少插件的云端卡片」，点击「删除云端数据」弹出根节点含 `data-hit-region="modal"` 的二次确认框。

- [x] **Step 2: 运行测试验证失败**

Run: `npx vitest run src/__tests__/SyncSettingsPanel.test.tsx`
Expected: FAIL。

- [x] **Step 3: 实现 `syncIpc.ts`、`SyncSettingsPanel.tsx`，并在 `SettingsApp.tsx`（新增 `sync` 页签）与 `CardGalleryModal.tsx`（轻量缺失插件提示条）最小接线**

样式严格复用 `StorageSettingsPanel.tsx` 的 `td-surface` / `td-surface-item` / `td-border-soft` / `td-input-surface` / `--td-*` 类名与变量，禁止大半径模糊。

- [x] **Step 4: 运行全量前端与样式守卫验证（按用户偏好不执行 `npm run build`，仅 `npx tsc --noEmit && npx vitest run`）**

Run: `npx tsc --noEmit && npx vitest run && npm run build`
Expected: 全部 PASS（含 `styleGuard.test.ts` 与 `SyncSettingsPanel.test.tsx`）。

---

## 自检清单（计划完成核对）

- Spec §1–§8 全部有对应 Task 覆盖：
  - 分层分片 + `manifest.json` + `ETag`/`If-Match` → Task 1 / 3 / 6
  - E2EE 预留信封（`enc: "none"`） → Task 1
  - DPAPI `sync_secrets.enc` 隔离 → Task 2
  - 动态默认同步清单 + `cardOverrides` + 4 个内置插件 manifest → Task 4
  - 唯一卡归并、非唯一卡独立、布局隔离、未知字段透传、随笔冲突副本、提醒重映射、剪贴板无单独上限且本地淘汰不写墓碑、90 天墓碑 GC → Task 5
  - 缺失插件 `stagedCards` 静默暂存与显式删除云端数据 → Task 6 / 7
  - 脱敏与防重入、8 秒启动延迟、5 秒防抖、退避重试 → Task 3 / 6
- 无 `TBD`/`TODO` 占位符，类型与接口名在 Task 间完全一致。
- 所有新建文件目标 ≤600 行，零新增第三方依赖。
