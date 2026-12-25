# 随笔速记卡片增强设计规范

- 日期：2026-12-25
- 状态：待用户评审
- 适用模块：`NotesCard`、`NotesStore`、`commands::workspace`、共享安全 Markdown 渲染组件

## 1. 背景与目标

当前「随笔速记」卡片（`src/components/NotesCard.tsx`）存在以下明显短板：

1. **视觉与信息重复**：快速录入直接将正文前 28 字作为标题、前 120 字作为预览，导致单行内容（如 `- 这是一条随笔`）标题与摘要重复且裸露 Markdown 符号。
2. **缺少增删改完整闭环**：后端 `NotesStore::delete_note` 已实现，但未暴露为 Tauri IPC 命令；列表项仅支持整行点击开弹窗，缺少悬停快捷操作（钉选 / 编辑 / 复制 / 删除）、标签展示与删除撤回。
3. **缺少 Markdown 渲染与编写体验**：弹窗仅提供纯 `<textarea>`，没有渲染预览、工具栏、快捷输入辅助或保存快捷键；也缺少将某条随笔直显为桌面便签的视图。

### 本期目标

- **双视图卡片（方案 C）**：
  - **列表视图（默认）**：紧凑检索、标签筛选、干净摘要、悬停快捷操作、快速录入识别 `#标签`、直接删除 + 底部 5 秒撤回。
  - **钉选便签视图（单条直显）**：每张随笔卡片独立保存 `notesConfig`（支持同时摆放「列表速记卡」和「钉选清单卡」），桌面直接渲染主题化 Markdown，并支持勾选 GFM 任务清单回写原文。
- **三模编辑弹窗（「编辑 / 分栏 / 预览」）**：零新增依赖，复用现有 `react-markdown` + `remark-gfm`（保持 `.md` + YAML frontmatter 100% 字节级无损，兼容 WebDAV 云同步）。
- **5 项轻量编写辅助**：斜杠 `/` 快捷块菜单、回车智能续行、快捷键与多行缩进、`?` 语法速查浮层（点击即插）、`Ctrl+S` / `Ctrl+Enter` / `Esc` 未保存保护。

### 非目标（一期明确不做）

- 不引入 Tiptap / CodeMirror 6 或任何新的 Markdown 双向转换依赖（后续按使用手感另行评估）。
- 不做 IDE 级语法报错红波浪线或拼写检查。
- 不改变 `.md` 文件存储格式与 WebDAV 同步协议。

## 2. 架构与模块划分

遵循 `AGENTS.md` 单文件体积规范（新文件 ≤ 600 行，避免把所有逻辑堆进 `NotesCard.tsx`）：

### 2.1 后端（Rust）

| 文件 | 改动内容 |
| --- | --- |
| `src-tauri/src/storage/notes.rs` | 1) 为 `NoteMeta` 增加可选字段 `updated_at: Option<i64>`（Unix 秒级时间戳，列表查询从文件 `mtime` 或 SQLite `updated_at` 读取；旧库通过兼容迁移/缺省 `None` 兜底，不破坏既有表）；<br>2) `save_note` 对 `title` 做单行清理（去掉 `\r`/`\n`）以防破坏 YAML frontmatter，正文保持原样无损写入。 |
| `src-tauri/src/commands/workspace.rs` | 新增 `#[tauri::command] pub fn delete_note(id: String, app: AppHandle, state: State<'_, AppState>) -> Result<bool, String>`：调用 `NotesStore::delete_note(&id)`、`state.sync.mark_dirty()` 并广播 `state:notes-updated`。 |
| `src-tauri/src/lib.rs` | 在 `invoke_handler` 中注册 `commands::delete_note`。 |

### 2.2 前端共享层（TypeScript）

| 文件 | 职责 |
| --- | --- |
| `src/shared/types.ts` | 为 `CardInstance` 增加可选字段：<br>`notesConfig?: { viewMode?: "list" \| "pinned"; pinnedNoteId?: string };`<br>（Rust 端 `cards.json` 为透传 JSON 对象，`sync/merge.rs` 天然保留未知键，零破坏兼容。） |
| `src/shared/ipc.ts` | 为 `NoteMeta` 增加可选 `updatedAt?: number`；新增 `deleteNote(id: string): Promise<boolean>` IPC 封装。 |
| `src/shared/noteMarkdownHelpers.ts`（新增） | 纯函数工具模块（便于单测）：<br>- `stripMarkdownPreview(body, title)`：生成不重复标题且剥离 Markdown 标记的干净摘要；<br>- `parseQuickNoteInput(raw)`：识别 `#标签`、清理标题前缀并保留原始正文；<br>- `toggleMarkdownTaskByIndex(body, taskIndex, checked)`：按渲染顺序精确翻转第 `taskIndex` 个非代码块 GFM 任务清单行（`- [ ]` ↔ `- [x]`）；<br>- `formatRelativeTime(updatedAt)`：格式化紧凑更新时间；<br>- `SLASH_TEMPLATES` / `applyToolbarSnippet` / `handleSmartEnter` / `handleSmartTab` / `handleFormatShortcut`。 |

### 2.3 前端组件层（React）

| 文件 | 职责 |
| --- | --- |
| `src/components/AiMarkdown.tsx` | 原地扩展可选能力（保持既有 AI 回复调用零破坏）：<br>- 新增可选 `onToggleTask?: (taskIndex: number, checked: boolean) => void`（配合 `input` 组件渲染主题化 checkbox；未传时为只读禁用态）；<br>- 保持 `isSafeUrl` 协议白名单、禁止 raw HTML、全部使用 `--td-*` 与 `td-surface*` 令牌。 |
| `src/components/NotesCard.tsx` | 瘦身并接线双视图容器：<br>- 标题栏增加「便签/列表切换」按钮与 `✎` 新建长篇按钮；<br>- 维护待删除队列（5 秒延迟提交 `deleteNote`）与底部撤回条；<br>- 按 `card.notesConfig?.viewMode` 渲染列表视图或 `PinnedNoteView`；<br>- 管理 `editingNote` 弹窗开关与 `onModalOpenChange`。 |
| `src/components/PinnedNoteView.tsx`（新增） | 钉选单条 Markdown 便签视图：<br>- 显示标题、标签、更新时间、切换下拉（任意选择其他随笔）、「编辑」「返回列表」；<br>- 使用 `AiMarkdown` 渲染正文，点击任务清单 checkbox 直接调用 `toggleMarkdownTaskByIndex` 并 `saveNote` 持久化；<br>- 若钉选 ID 已被删除或不存在，自动回退提示并允许一键切回列表或重选。 |
| `src/components/NoteEditorModal.tsx`（新增） | 三模 Markdown 编辑弹窗（`data-hit-region="modal"`）：<br>- 「编辑 / 分栏 / 预览」切换，默认 `split`（窄屏自动降级为单栏切换）；<br>- 标题 + 标签输入 + 工具栏（带快捷键 `title` 提示）+ `?` 语法速查浮层（点击即插）；<br>- 左侧 `<textarea>` 接入 5 项编写辅助；右侧 `AiMarkdown` 实时预览且支持直接勾选任务清单回写左侧原文；<br>- 底部「删除随笔」「钉选到桌面」「重置改动」「保存随笔」与 `未保存` 徽标；<br>- 关闭/按 `Esc` 遵循层级优先：先关 `/` 菜单或 `?` 速查，再检查未保存提示确认。 |
| `src/components/NoteSlashMenu.tsx`（新增） | 轻量 `/` 快捷块菜单组件：固定锚定在工具栏下方左侧，支持关键字过滤、`↑/↓` 导航、`Enter` 插入、`Esc` 关闭，完全避开 `<textarea>` 中文折行像素测宽偏移问题。 |

## 3. 核心交互与数据流

### 3.1 列表视图与干净摘要
- 快速录入框输入内容按 `Enter`：
  - `parseQuickNoteInput` 提取末尾/行内 `#标签`（忽略代码块场景或仅提取独立 `#词`）；
  - 标题剥离行首 `# ` / `- ` / `* ` / `- [ ] ` 标记后取首行前 28 字符；
  - **保存的 `.md` 正文保持用户输入原文不改写**。
- 摘要展示：`stripMarkdownPreview(preview, title)` 剥离 Markdown 标记并跳过与标题完全一致的首行；若只有一行内容则显示紧凑标签/时间或「单行速记」，不再把同一句话显示两遍。
- 列表项悬停（窄屏/触摸常显轻量透明度）提供：`钉选`、`编辑`、`复制`、`删除`。
- 顶部提供搜索框 + 基于当前随笔聚合的标签筛选药丸（`全部` + 各 `#tag`）。

### 3.2 每卡独立的钉选双视图
- 钉选状态存储在 `card.notesConfig`：
  - `viewMode`: `"list"`（默认）或 `"pinned"`；
  - `pinnedNoteId`: 目标随笔 ID。
- 通过现有 `onUpdateCard` 写回卡片配置，与桌面布局/抽屉态自动同步。
- 若用户点击列表中的「钉选」按钮：将该卡片 `pinnedNoteId` 设为该条并切换至 `pinned` 视图（可一键「返回列表」查看全部随笔或通过底部下拉切换到另一条）。
- 若用户同时存在两张随笔卡片，每张卡片的视图和钉选对象互不影响。

### 3.3 删除与 5 秒撤回（防云同步假墓碑）
- 点击删除（列表项或编辑弹窗）时：
  1. 立即从 UI 可见列表中移除，并把被删记录暂存进卡片的 `pendingDeletes` Map（`id -> { meta, timerId }`）；
  2. 底部显示撤回条：`已删除「标题」 · 撤回 (5s)`；若连续删除多条，以最新一条展示提示，但前一条的定时器到期仍会独立真实提交（或在新删除触发时仅刷新最新提示）；
  3. 5 秒内点击「撤回」：取消定时器、从 `pendingDeletes` 移除、恢复展示（**不触发后端删除与 WebDAV 墓碑**）；
  4. 5 秒到期（或组件卸载 `useEffect` cleanup / `beforeunload`）：正式调用 `deleteNote(id)`，后端删除 `.md` 文件、FTS5 索引、标记 `sync.mark_dirty()` 并广播 `state:notes-updated`。
- 若用户删的是当前钉选中的随笔：待撤回期间 `PinnedNoteView` 显示空态/下一条候选，撤回后自动恢复原钉选展示。
- 刷新同步（`state:notes-updated` / `focus`）时自动过滤掉仍在 `pendingDeletes` 中的 ID，防止撤回窗口期内条目短暂“闪回”。

### 3.4 5 项 Markdown 编写辅助
1. **`/` 斜杠快捷菜单**：在行首或空白字符后输入 `/` 触发，继续输入非空字符实时过滤（支持中文名与英文别名，如 `todo`、`code`、`table`、`quote`、`date`）；`Enter` 替换 `/关键字` 为对应模板并把光标放到占位词上。
2. **回车智能续行**：匹配行首 `^(\s*)(- \[[ xX]\] |- |\* |\+ |(\d+)\. |> )`：
   - 行内有正文：插入换行 + 同缩进前缀（有序列表序号 `+1`，任务清单续 `- [ ] `）；
   - 行内无正文（空前缀行）：删除当前行前缀并保留普通换行，自然退出列表/引用。
3. **快捷键与缩进**：
   - `Ctrl/Cmd+B`：包裹/插入 `**...**`
   - `Ctrl/Cmd+I`：包裹/插入 `*...*`
   - `Ctrl/Cmd+K`：包裹/插入 `[文本](url)`（异步读取剪贴板若匹配 `https?://` 则自动填入链接地址）
   - `` Ctrl/Cmd+` ``：包裹/插入 `` `...` ``
   - `Tab` / `Shift+Tab`：单行或多行选中时增删 2 个前导空格，保持选区不丢失。
4. **`?` 语法速查浮层**：工具栏右侧按钮切换显示 8 条高频语法及快捷键，点击任意条目直接按工具栏逻辑插入光标处并关闭浮层。
5. **保存快捷键与未保存保护**：
   - `Ctrl/Cmd+S`：保存当前随笔并留在弹窗（更新 `未保存` 徽标状态并轻提示「已保存」）；
   - `Ctrl/Cmd+Enter`：保存并关闭弹窗；
   - `Esc` / 点遮罩 / 点 `×`：优先关闭 `/` 菜单或 `?` 速查浮层；若仍有未保存改动，弹出简洁内联确认条（「放弃未保存的改动？」— `继续编辑` / `放弃`）。

## 4. 错误处理与样式规范

- **错误处理**：`deleteNote` 到期失败时把随笔重新恢复到列表并展示顶部错误条；`saveNote` 失败保留弹窗及用户编辑内容，不丢失草稿；任务清单回写失败时回滚勾选状态并提示。
- **样式红线**：所有新组件严格使用 `--td-*` 与 `td-surface` / `td-surface-item` / `td-border-soft` / `td-backdrop`，禁止 `backdrop-blur-xl/2xl` 与硬编码表面色，保证 `src/__tests__/styleGuard.test.ts` 通过；弹窗根节点声明 `data-hit-region="modal"`。
- **代码安全与注释**：`AiMarkdown` 禁止 raw HTML、强制校验链接协议白名单；所有新增代码使用中文注释；`notes.rs` 保留既有 `validate_note_id` 防路径穿越。

## 5. 测试计划

1. **Rust 单测**（`src-tauri/src/storage/notes.rs`）：
   - `title` 含换行符时保存与重新解析 frontmatter 正常；
   - `NoteMeta.updated_at` 正确返回时间戳；
   - 既有 `delete_note` 与路径穿越测试全部继续通过。
2. **前端纯函数单测**（`src/__tests__/noteMarkdownHelpers.test.ts`，新增）：
   - `stripMarkdownPreview` 去重复标题与符号剥离；
   - `parseQuickNoteInput` 解析 `#标签` 与保留正文；
   - `toggleMarkdownTaskByIndex` 按顺序精确切换指定任务状态且跳过围栏代码块内 `- [ ]`；
   - 智能回车续行（列表 / 有序递增 / 任务清单 / 引用 / 空行退出）、`Tab/Shift+Tab` 缩进、快捷键包裹。
3. **组件交互测试**（`src/__tests__/notesCard.test.tsx`，新增）：
   - 列表视图渲染无重复标题、标签筛选、搜索；
   - 删除后立即隐藏、5 秒内撤回不调用 `deleteNote`、超 5 秒正式调用 `deleteNote`；
   - 钉选视图渲染 Markdown、勾选任务清单调用 `saveNote` 回写、`onUpdateCard` 写入 `notesConfig`；
   - 编辑弹窗「编辑 / 分栏 / 预览」切换、`/` 快捷菜单过滤插入、`?` 速查插入、`Ctrl+S` / `Esc` 未保存保护。
4. **全量门禁**：
   - Rust：`cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test`；
   - 前端：`npx tsc --noEmit`、`npx vitest run`（含 `styleGuard.test.ts`）、`npm run build`、`git diff --check`。
