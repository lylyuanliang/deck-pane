# Deck Pane WebDAV 云同步设计规格书

- **日期**：2026-12-24
- **状态**：已确认设计（待评审进入实施计划）
- **范围**：第一期（轻量非高敏工作区数据 + 剪贴板文本/链接历史 + 动态卡片同步清单 + 预留 E2EE 加密信封）

---

## 1. 背景与目标

用户需要在多台 Windows 设备之间同步 Deck Pane 的常用效率数据（卡片内容、随笔、提醒、剪贴板文本历史与跨机安全偏好），并以 **WebDAV** 作为首期远端存储后端，兼容坚果云、Alist、Nextcloud、OwnCloud、群晖等常见服务。

### 1.1 非目标（一期明确不做）

- 不直接同步原始 `deck-pane.db` / `notes/idx.db`（WAL 模式整库同步存在损坏与锁冲突风险）。
- 不同步高敏数据：`vault` 保险箱、`mail` 邮箱账号/凭据/消息/草稿/联系人、`ai_secrets.enc` / `ai_providers` / `ai_sessions` / `ai_messages`。
- 不同步图片及大二进制：`clipboard-images/`、`icon-cache/`、`cache/`（含 `ingress.json`）、`config/snapshots/`、`config/layout_history.json`、`desktop_icons_hidden.flag`。
- 不实现二期端到端加密（E2EE）主密码交互与加解密流程；**一期仅预留统一的加密信封格式**。
- 不同步已废弃卡片类型（如 `folder_mirror`）的新建操作。
- 不跨机同步桌面/抽屉布局与显隐状态（保持每台机器独立）。

---

## 2. 总体架构与技术选型

采用 **「分层分片对象 + 中心 `manifest.json` 乐观锁」** 架构。

### 2.1 依赖复用

完全复用 [Cargo.toml](../../../src-tauri/Cargo.toml) 现有依赖，不引入重型同步 SDK：
- HTTP / TLS：`reqwest 0.12`（`native-tls`，走 Windows SChannel，自动信任系统根证书）
- 哈希与摘要：`sha2 0.10`
- 序列化与时间：`serde` / `serde_json` / `chrono`
- 异步调度：`tokio`
- 凭据保护：复用 `src-tauri/src/storage/vault.rs` 中的 `dpapi_protect` / `dpapi_unprotect`（Windows DPAPI）

### 2.2 远端 WebDAV 目录结构

默认根目录：`<webdav_root>/deck-pane-sync/v1/`（`webdav_root` 由用户配置，默认建议独立目录如 `/deck-pane-sync/`）。

```text
<webdav_root>/deck-pane-sync/v1/
├── manifest.json                   # 中心索引：协议版本、修订号、HLC、分片摘要表
├── tombstones.json                 # 删除墓碑集合（默认保留 90 天后 GC）
├── settings/
│   └── shared.json                 # 跨机安全偏好（白名单字段）
├── cards/
│   ├── unique__<typeId>.json       # 唯一卡片分片（如 unique__todo-list.json）
│   └── card__<cardId>.json         # 非唯一卡片分片（如 card__c_abc123.json）
├── notes/
│   └── <noteId>.md                 # 随笔原文（与本地 notes/*.md 一一对应）
├── reminders/
│   └── state.json                  # 提醒规则与状态摘要
└── clipboard/
    └── text.json                   # 剪贴板文本/链接历史（含置顶标记）
```

> 兼容性设计：同步过程基本只使用 `MKCOL`、`HEAD`、`GET`、`PUT`、`DELETE` 与 `ETag` / `If-Match`，不依赖复杂的 `PROPFIND` XML 解析或 WebDAV `LOCK`，最大程度兼容坚果云、Alist 等对 WebDAV 特性支持不齐或有限频的服务。

---

## 3. 加密信封与数据模型

### 3.1 统一分片信封（预留 E2EE）

所有 JSON 分片（`settings/shared.json`、`cards/*.json`、`reminders/state.json`、`clipboard/text.json`、`tombstones.json`）均包裹在同一信封结构中：

```json
{
  "schemaVersion": 1,
  "enc": "none",
  "kdf": null,
  "saltB64": null,
  "nonceB64": null,
  "hash": "sha256:<hex>",
  "hlc": { "wallMs": 1798090000000, "counter": 1, "deviceId": "dev_xxx" },
  "updatedAt": "2026-12-24T06:20:00Z",
  "deviceId": "dev_xxx",
  "payload": {}
}
```

- 一期固定 `enc: "none"`，`payload` 为明文 JSON 对象，`hash` 对规范化序列化后的 `payload` 计算 SHA-256。
- 二期启用 E2EE 时切换为 `enc: "aes-256-gcm"`、`kdf: "argon2id"`，并将密文写入 `ciphertextB64`（省略明文 `payload`），无需变更目录结构与 `manifest.json` 索引逻辑。
- `notes/<noteId>.md` 一期直接存储标准 Markdown（保留 frontmatter 与正文可读性）；其 SHA-256 哈希与 HLC 记录在 `manifest.json` 的 `shards["notes/<noteId>.md"]` 中；二期若开启全量 E2EE，可切换为 `notes/<noteId>.md.enc` 写入信封。

### 3.2 `manifest.json` 中心索引

```json
{
  "schemaVersion": 1,
  "revision": 42,
  "hlc": { "wallMs": 1798090000000, "counter": 3, "deviceId": "dev_a" },
  "updatedAt": "2026-12-24T06:20:00Z",
  "shards": {
    "cards/unique__todo-list.json": {
      "hash": "sha256:...",
      "size": 2418,
      "hlc": { "wallMs": 1798090000000, "counter": 2, "deviceId": "dev_a" },
      "updatedAt": "2026-12-24T06:19:50Z",
      "deviceId": "dev_a",
      "kind": "card",
      "cardTypeId": "todo-list",
      "unique": true
    },
    "notes/n_123.md": {
      "hash": "sha256:...",
      "size": 812,
      "hlc": { "wallMs": 1798089900000, "counter": 1, "deviceId": "dev_b" },
      "updatedAt": "2026-12-24T06:18:20Z",
      "deviceId": "dev_b",
      "kind": "note"
    }
  }
}
```

### 3.3 混合逻辑时钟（HLC）与排序规则

所有合并比较统一使用 `(wallMs, counter, deviceId)` 字典序：
- 本地产生写入时：`nextWall = max(localWall, nowMs)`；若 `nextWall == localWall` 则 `counter += 1`，否则 `counter = 0`。
- 收到远端 HLC 时：`nextWall = max(localWall, remoteWall, nowMs)`，按标准 HLC 算法推进 `counter`。
- 平局时以 `deviceId` 字典序作为确定性兜底，确保不同机器得出完全一致的合并结论。

---

## 4. 同步范围与动态默认清单

### 4.1 域级开关

在 `config/settings.json` 中新增 `sync` 配置对象（**严禁存储密码/Token**）：

```json
{
  "sync": {
    "enabled": false,
    "endpointUrl": "",
    "remoteBasePath": "/deck-pane-sync/v1",
    "username": "",
    "pollIntervalMinutes": 0,
    "syncNotes": true,
    "syncReminders": true,
    "syncClipboardText": false,
    "syncSharedSettings": true,
    "cardOverrides": {}
  }
}
```

- `pollIntervalMinutes`：`0` 表示关闭定时轮询（推荐默认，避免触发网盘限频）；可选 `15` / `30` / `60`。
- `syncClipboardText`：默认 `false`（用户显式开启时界面展示一行隐私提示：剪贴板可能偶含验证码或临时密码，当前一期未开启 E2EE）。
- `cardOverrides`：`Record<typeId, boolean>`，**仅保存用户手工改动过的项**；未出现在映射中的类型一律跟随动态默认规则。

### 4.2 插件 Manifest 扩展与动态默认清单规则

在 `src-tauri/src/plugins/manifest.rs` 的 `CardTypeContribution` 增加可选字段（向后兼容旧插件）：

```rust
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CardSyncSpec {
    /// 是否允许参与云同步（默认 true；私密/纯展示无状态卡可设为 false）
    pub syncable: Option<bool>,
    /// 未被用户覆写时是否默认勾选（默认 false；内置与明确推荐的插件可设为 true）
    pub default_enabled: Option<bool>,
}
```

动态汇总来源（每次打开设置页或执行同步前实时计算，不写入静态硬编码总表）：
1. **核心卡片**（来自 `CORE_CARD_TEMPLATES` 与后端对应注册表）：
   - `container`：可勾选，默认**勾选**；
   - `notes`：可勾选，默认**勾选**（控制卡片实例；随笔正文另由 `syncNotes` 控制，UI 文案明确提示关联关系）；
   - `vault`：硬排除，**不可勾选**（高敏凭据）；
   - `folder_mirror`：硬排除，**不可勾选**（已废弃）。
2. **已安装插件声明的卡片**（来自插件扫描结果）：
   - 声明 `privacy: true`（如 `builtin.mail`）：一期硬排除，**不可勾选**（标注“私密卡片，待端到端加密支持”）；
   - 声明 `sync.syncable === false`（如纯展示 `desktop-clock`、实时状态 `system-monitor`）：硬排除，**不可勾选**；
   - 其余插件：可勾选；若声明 `sync.defaultEnabled === true`（如 `builtin.todo` 的 `todo-list` / `reminder-board` 及支持该字段的市场插件），默认**勾选**；
   - `builtin.desktop-organizer`、`builtin.ai` 显式声明 `sync.defaultEnabled: false`（`desktop-organizer` 绑定本机桌面路径，`ai-assistant` 涉及会话与密钥）；
   - 未声明 `sync` 字段的第三方非私密插件：**可勾选，默认不勾选**。
3. **云端已知但本机未安装的卡片类型**（来自 `manifest.json`）：
   - 同样出现在清单中（标注“未安装插件”），允许用户选择是否在云端保留/删除，但本机不主动反推删除。

### 4.3 跨机安全偏好白名单（`settings/shared.json`）

- **允许同步**：`fontFamily`、`fontScale`、`singleClickOpen`、`cardOpacity`、`dockEdge`、`drawerTrigger`、`hoverDebounceMs`、`hideDelayMs`、`fullscreenQuiet`、`reminders.defaultLeadMinutes`、`reminders.quietHours`、`reminders.defaultDelivery`。
- **禁止同步（本机专属）**：`customDataDir`、`autostart`、`layoutLocked`、`orbPosition`、`orbStyle`、`desktopChromeMode`、`ambientClock`、`themeId`（不同设备屏幕与主题偏好独立）、`hotkeys`（避免双机快捷键冲突，后续可作为独立可选项评估）、`privacy`、`enabledPlugins`、`ignoredPluginVersions`、`autoCheckUpdates`、`ignoredAppVersion`、`ingressEnabled`、`ingressPort`、`sync`。

---

## 5. 合并策略、布局隔离与异常处理

### 5.1 布局独立（不跨机覆盖）

卡片分片序列化时**显式剥离**以下本机字段：
- `desktopLayout`
- `desktopLayoutsByViewport`
- `hidden`
- `collapsed`
- `hiddenInDrawer`
- `drawerOrder`

云端新增卡片落到本机时：
- 调用现有 `findEmptyDesktopSlot` 查找空白槽位生成本机 `desktopLayout`（仅在本机无该卡时执行一次，不挤乱既有卡片位置）。
- 若目标机已有该卡片，则**只合并业务数据字段与标题**，绝不改动本机布局与显隐状态。

### 5.2 唯一卡与非唯一卡合并规则

1. **唯一卡片（`unique: true`，如 `todo-list`、`reminder-board`）**：
   - 分片键固定为 `cards/unique__<typeId>.json`。
   - 若 A、B 两机首次启用同步前各自生成了不同 `card.id` 的同一唯一卡，本地在 `sync_state.json` 的 `uniqueCardBindings[typeId] = localCardId` 绑定到本机既有卡片，**绝不新建第二张重复卡**。
   - 卡片内容按条目级合并（如 `todo-list` 的 `todos` 按 `todo.id` 做 HLC+LWW + 墓碑合并）。
   - **标题冲突**：按分片级 `titleHlc` 做 LWW。
2. **非唯一卡片（如 `container`、`notes`、第三方多实例卡）**：
   - 分片键固定为 `cards/card__<cardId>.json`。
   - 两台机器各自新建的不同 `card.id` 卡片**各自独立保留**，即使标题相同也不强行合并。
   - 同一 `card.id` 的 `container.items` 按 `item.id` 做条目级合并（HLC+LWW + 墓碑）。
   - 指向本机失效绝对路径的条目（如 `D:\...` 在另一台机器不存在）：原样保留，不自动删除；UI 上由既有存在性检查温和提示。
3. **未知字段透传**：
   - 若远端 `pluginConfig` 或卡片对象包含当前版本宿主/插件不识别的字段，本地合并与回写时必须保留未知字段（`serde_json::Map` 保留合并），防止旧版本设备静默抹除新版本字段。

### 5.3 随笔（`notes/*.md`）合并与冲突副本

- 所有 `notes` 卡片实例共享本地 `notes/` 目录，正文池按 `note.id` 独立增量同步。
- 比较基准：本地 `sync_state.json` 中记录每个 `noteId` 上次成功同步的 `baseHash`。
  - 仅远端变化 → 下载覆盖本地并更新 `notes/idx.db`；
  - 仅本地变化 → 上传远端；
  - 双端均相对 `baseHash` 发生变化且内容哈希不同 → **不静默覆盖**：远端版本写入新文件 `<noteId>__conflict_<shortDeviceId>_<ts>.md`（标题追加 ` (冲突副本-<deviceShort>)`），本地版本保留，并触发前端刷新与轻量通知提示用户手动合并。

### 5.4 提醒（`reminders`）合并与重映射

- 导出 `reminders/state.json` 时，同时记录 `producerCardUniqueKey`（如 `plugin:todo-list`）与 `producerCardId`。
- 导入目标机时：
  - 若存在 `producerCardUniqueKey` 且本机有唯一卡绑定，**自动将 `producer_card_id` 重映射为本机 `card.id`**，确保 `UNIQUE(producer_card_id, source_entry_id)` 正确去重，避免孤儿提醒。
  - 若来源卡为缺失插件卡片，仅保存在同步暂存数据中，待插件安装后激活。
- 规则状态按 `(producerKey, source_entry_id)` 做 HLC+LWW；`done` / `skip` 流水事件做集合并集（按 `(occurrence_at, action)` 去重），避免双机重复弹提醒。

### 5.5 剪贴板历史（仅文本/链接）

- 仅同步 `kind` 为 `text` / `link`（排除 `image`），且单条 UTF-8 字节数不超过 **256 KB**（超出时静默跳过上传并在同步摘要计数 `skippedOversize` 中展示）。
- **不单独设置同步数量上限**：合并结果受目标机现有本地文本配额（[clipboard_db.rs](../../../src-tauri/src/storage/clipboard_db.rs) 默认 200，可调 10～2000）约束，置顶条目优先保留。
- **关键防误删约束**：因本地配额淘汰而清理的旧条目，**绝不写入云端删除墓碑**；仅当用户显式执行单条删除或「清空未置顶」时，才按内容 SHA-256（或稳定条目 ID）写入删除墓碑。
- 去重规则：以 `sha256(kind + "\n" + content)` 作为逻辑去重键，`pinned` 采用 `OR` 倾向（一端置顶优先保留，除非另一端有更新的取消置顶 HLC）。

### 5.6 未安装 / 已卸载插件卡片（静默暂存）

- 当拉取到的卡片分片对应的 `typeId` 在本机未安装（或插件被卸载）时：
  - 将完整分片摘要与最新载荷存入本机 `config/sync_state.json` 的 `stagedCards`；
  - **不写入桌面 `cards.json` 展示区，不占用桌面槽位，绝不向远端写删除墓碑**。
- 设置页「云同步 → 缺少插件的云端卡片」与画廊顶部轻量提示区展示该列表：
  - 提供「前往插件市场安装」按钮（装好后自动触发一次激活合并）；
  - 提供「删除云端数据」按钮（二次确认弹窗，声明 `data-hit-region="modal"`，明确告知会影响全部同步设备）。
- 用户在本机**卸载插件**时，默认只改变本机安装状态，**不自动删除云端对应卡片分片**。

### 5.7 删除墓碑与 GC

- `tombstones.json` 按实体类型记录删除墓碑：`cards`、`items`、`notes`、`reminders`、`clipboard`，每条含 `{ key, hlc, deletedAt }`。
- 合并时若 `tombstone.hlc > entity.hlc`，则视为已删除；若某设备在删除后又产生更新的 `entity.hlc`，则以更新操作为准（允许复活）。
- 超过 **90 天** 的墓碑在推送 `tombstones.json` 时自动清理（前提是当前 `manifest` 修订成功且距上次 GC 已满 24 小时，避免高频震荡重写）。

---

## 6. 同步生命周期、并发与安全

### 6.1 同步流程（Pull → Merge → Push）

1. 获取进程内互斥锁（防重入；若已有任务运行则返回 `busy` 状态或排队标记 `dirty = true`）。
2. `GET manifest.json`，记录响应头 `ETag`（远端不存在 404 时按首次初始化处理：`MKCOL` 创建目录树）。
3. 对比本地 `sync_state.json` 中记录的分片哈希，仅 `GET` 新增或哈希变更的远端分片（及 `tombstones.json`）。
4. 在内存完成纯函数合并，生成变更计划（本地待应用 + 远端待上传）。
5. 事务性落盘本地变更（遵循原子写盘；`notes/idx.db` 随 `.md` 写入同步更新），并广播既有事件：`state:cards-updated`、`state:notes-updated`、`state:reminders-updated`、`state:clipboard-updated`、`state:settings-updated`、`state:sync-updated`。
6. 仅 `PUT` 发生变更的远端分片（先写分片、再写 `tombstones.json`、最后更新 `manifest.json`——保证 `manifest.json` 为提交点）。
7. 写 `manifest.json` 时携带 `If-Match: <ETag>`：
   - 收到 `412 Precondition Failed` / `409 Conflict`：重新回到步骤 2 拉取最新 `manifest.json` 并重新合并，最多重试 **3 次**；
   - 若服务端完全不返回 `ETag`：退化为写前再 `GET` 校验一次 `revision`，不一致则重拉重合并。
8. 更新本地 `config/sync_state.json` 并广播 `state:sync-updated`。

### 6.2 触发策略与退避

- **启动同步**：应用启动后延迟 **8 秒** 静默执行一次（不阻塞首屏渲染）。
- **变更防抖**：已勾选域发生本地修改后防抖 **5 秒** 触发增量推送。
- **定时轮询**：仅当 `pollIntervalMinutes > 0` 时启用。
- **手动触发**：设置页「立即同步」按钮无视防抖立即执行。
- **失败退避**：遇到网络错误或 `429` / `5xx` 时记录错误摘要并按 `30s → 2m → 10m → 30m` 指数退避，绝不阻塞本地操作。

### 6.3 凭据与隐私安全

- WebDAV 账号密码独立加密存储在 `<data_root>/sync_secrets.enc`（Argon2 + AES-256-GCM + Windows DPAPI），**不写入 `settings.json`，不写入 `VaultCard` 列表，也不受 `core:vault` 隐私锁锁定阻塞**。
- 所有错误返回、UI 提示与日志必须脱敏，**严禁输出密码、`Authorization` Header 或带凭据的 URL**。
- `storage/maintenance.rs` 中可将 `sync_secrets.enc` 与 `config/sync_state.json` 纳入受保护项（不可被缓存清理误删）。
- `endpointUrl` 仅允许 `https://` 与本地测试/内网 `http://`（对非本机/非内网 `http://` 在 UI 给出明文传输警告）。

---

## 7. 模块拆分与前端设计

### 7.1 Rust 后端模块（遵守 `AGENTS.md` 单文件 ≤600 行）

```text
src-tauri/src/sync/
├── mod.rs          # 模块入口与公共符号重导出
├── types.rs        # SyncConfig / SyncStatus / Manifest / Hlc / Tombstone / StagedCard / ChecklistItem
├── envelope.rs     # 信封封装、SHA-256、E2EE 预留字段校验
├── secrets.rs      # sync_secrets.enc DPAPI 读写与 Debug 脱敏
├── webdav.rs       # reqwest WebDAV 客户端（MKCOL/HEAD/GET/PUT/DELETE/ETag/429 退避）
├── checklist.rs    # 动态默认同步清单计算（核心卡 + 插件 manifest + 云端已知卡）
├── merge.rs        # 纯函数合并引擎（唯一卡/非唯一卡/随笔冲突副本/提醒重映射/剪贴板去重/未知字段透传）
└── engine.rs       # 同步编排器（锁、防抖、启动延迟、退避、落盘接线、事件广播）
```

新增命令模块：`src-tauri/src/commands/sync.rs`，并在 `src-tauri/src/lib.rs` 注册：
- `sync_get_config`
- `sync_save_config`（支持单独传 `password: Option<String>`，留空表示保持已存密码不变）
- `sync_clear_credentials`
- `sync_test_connection`（校验鉴权，并自动探测/尝试 `MKCOL` 创建远端目录）
- `sync_get_status`
- `sync_run_now`
- `sync_get_checklist`
- `sync_delete_remote_card`（显式写入墓碑并删除远端卡片分片）

最小改动既有文件：
- `src-tauri/src/plugins/manifest.rs`：`CardTypeContribution` 新增可选 `sync: Option<CardSyncSpec>`
- `src-tauri/src/commands/mod.rs`：`DockSettingsData` 新增 `#[serde(default)] pub sync: SyncConfig`
- `src-tauri/src/storage/maintenance.rs`：将 `sync_secrets.enc` 标为受保护项

### 7.2 前端模块与界面约束

- 新增 `src/shared/syncTypes.ts`（TS 类型与 IPC 封装）
- 新增 `src/components/settings/SyncSettingsPanel.tsx`（独立设置页签，严禁继续堆叠进超标设置主文件）：
  1. **WebDAV 连接区**：同步开关、服务地址（含非加密 HTTP 警示）、用户名、应用密码（已配置时占位提示留空不变）、「测试连接」与「保存」；
  2. **状态栏**：上次同步时间、状态/脱敏错误、最近同步变更统计（拉取/推送/冲突副本/跳过超大文本）、「立即同步」按钮；
  3. **同步内容与动态卡片清单**：域开关（随笔正文、提醒规则、剪贴板文本含隐私提示、偏好设置）+ 动态卡片勾选列表（展示来源标签、默认状态、硬排除原因说明）；
  4. **缺少插件的云端卡片**（仅非空时展示）：卡片标题、类型 ID、来源设备、「去市场安装」与「删除云端数据」按钮。
- 画廊顶部轻量角标/条幅：当 `stagedCards.length > 0` 时提示“云端有 N 张卡片需要安装对应插件”，点击跳转设置页对应区域。
- 样式红线：统一使用 `td-surface` / `td-surface-item` / `td-border-soft` / `--td-*` CSS 变量，禁止硬编码表面色与大半径 `backdrop-blur-xl/2xl`；确认删除弹窗根节点声明 `data-hit-region="modal"`。

---

## 8. 测试与验证计划

### 8.1 Rust 单元测试

- `envelope.rs`：信封封装/校验/SHA-256 一致性/非法 `enc` 版本拒绝。
- `merge.rs`：
  - 唯一卡双机不同 `card.id` 归并，且不产生重复卡；
  - 非唯一卡同名不同 `card.id` 保持独立，同 `card.id` 的 `items` 条目级合并；
  - 未知 `pluginConfig` 字段透传不丢失；
  - `notes` 双端并发修改生成冲突副本，单端修改直接覆盖；
  - `reminders` `producer_card_id` 按 `uniqueKey` 自动重映射；
  - 剪贴板文本按内容哈希去重、跳过 >256 KB 与图片、本地配额淘汰不生成删除墓碑；
  - HLC 排序、墓碑防复活、90 天墓碑 GC 边界。
- `checklist.rs`：硬排除项（`vault` / `mail` / `folder_mirror` / `syncable: false`）、动态默认勾选、未声明插件默认不勾选、`cardOverrides` 优先级、云端未知类型保留。
- `webdav.rs`：使用本地临时 HTTP Mock Server（`tokio::net::TcpListener`）覆盖 `MKCOL`、`GET`、`PUT`、`If-Match`/`412` 重试、缺失 `ETag` 兜底、`401`/`429` 错误脱敏（断言错误文本不含密码/Authorization）。

### 8.2 前端测试与门禁

- Vitest 新增 `SyncSettingsPanel.test.tsx`：配置保存、密码留空保留、动态清单渲染与 `cardOverrides` 切换、剪贴板隐私提示、缺失插件暂存区按钮与确认弹窗 `data-hit-region="modal"`。
- 必过验证门禁：
  - `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check`
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
  - `cargo test --manifest-path src-tauri/Cargo.toml`
  - `npx tsc --noEmit`
  - `npx vitest run`（含 `styleGuard.test.ts`）
  - `npm run build`
