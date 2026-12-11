# 悬浮球插件化实施计划

> 设计要求见 `docs/superpowers/specs/2026-12-11-orb-plugin-skin-design.md`
> 目标：宿主支持插件提供的悬浮球皮肤；内置只保留一套兜底；`radial-stack` 转成市场插件
> 完成标准：宿主前端全绿 + Rust 全绿 + 本地打出 `orb-radial` 插件包（不发布 npm）

## 步骤

| 步骤 | 内容 | 交付物 | 状态 |
| :--- | :--- | :--- | :--- |
| P0 | 计划与契约冻结 | 本文件 | 完成 |
| P1 | Rust：`contributes.orb` 解析 + 校验 + 资源加载与清洗 | `manifest.rs`、`loader.rs`、测试 | 完成 |
| P2 | TS：绑定引擎（模板挂载、行为绑定、repeat、值节点、清理） | `src/components/orb/*` | 完成 |
| P3 | TS：插件皮肤的行为外壳（拖拽/开合/命中/滚轮）内置在渲染器里，非插件路径复用原组件 | `OrbPluginSkin.tsx` | 完成 |
| P4 | 内置兜底保留现有 `FloatingStack` 组件（不改写成模板，零视觉回归） | `FloatingStack.tsx` 原样 | 完成 |
| P5 | 解析器 + 设置页动态项 + 回退/改写存储值 + 切皮肤重算命中 | `orbSkin.ts`、`SettingsApp`、`DesktopApp` | 完成 |
| P6 | 插件库：`@deckpane/orb-radial` 包（manifest/模板/CSS/详情） | `deck-pane-plugins/plugins/orb-radial/*` | 待办 |
| P7 | 市场维度：前端新增「悬浮球」筛选与标签（能力值由插件索引提供） | `PluginMarketPanel.tsx` | 完成 |
| P8 | 本地打包验证：插件库 `pack-release --skip-npm-check` 产出 tgz 并解包核对 | 本地 `dist-release/*.tgz` | 待办 |
| P9 | 全量验证与汇报 | tsc / vitest / cargo test / fmt / clippy | 待办 |

## 契约（实现基准，勿改）

### manifest

```json
"contributes": {
  "orb": { "id": "deckpane.orb-radial", "name": "环形菜单悬浮球", "entry": "orb.html", "css": "orb.css", "tokens": "orb.tokens.json" }
}
```

### 行为绑定 `data-orb`

| 绑定 | 宿主行为 | 缺失时 |
| :--- | :--- | :--- |
| `drag` | 拖拽、写回 `settings.orbPosition`、悬停展开 | 不跟手 |
| `panel` | 展开/收起、防越界、面板滚轮 | 不展开 |
| `actions` + 子 `data-action` | 执行宿主动作 | 该动作无入口 |
| `pager` + 子 `data-pager` | 上一页/下一页/新建页/删空页 | 该按钮无入口 |
| `dots` | 可点击页码点 | 无 |
| `stage` | 承载 repeat 页卡 | 无页面区 |
| `page-card` | 切页、双击重命名、当前页态 | 无切页 |

动作白名单：`new-card` / `cycle-theme` / `align-desktop` / `toggle-hide-all` / `open-settings`。

### 值节点 `data-orb-value`

`page-badge` / `current-page` / `page-count` / `page-index` / `page-name` / `card-count` / `thumbnail` / `dots` / `action-label` / `icon`。

属性：`page="current|next|0..3"`、`format="padded"`、`name="plus|theme|grid|eye|gear"`、`data-action`、`prefix`/`suffix`。
未知值名渲染为空，不报错。

### 重复模板

```html
<template data-orb-repeat="pages">
  <div data-orb="page-card">
    <span data-orb-value="page-index" data-format="padded"></span>
    <div data-orb-value="thumbnail"></div>
    <span data-orb-value="page-name"></span>
  </div>
</template>
```

宿主按页克隆、追加进 `stage`，并在克隆根与内部节点写 `data-page`、`data-orb-state="current|auto|empty"`。

### 安全

- HTML：禁 `<script>`、`on*`、`<iframe>`、`<object>`、`<embed>`
- CSS：复用 `sanitize_theme_css`
- 资源：`resolve_plugin_asset` 防目录穿越
- 不做质量校验；加载失败回退 `builtin.orb-stack`

## 验证命令

```text
npx tsc --noEmit
npx vitest run
cargo test --manifest-path src-tauri/Cargo.toml --lib
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cd deck-pane-plugins && node scripts/pack-release.mjs --skip-npm-check
```

不执行：`npm run tauri build`、`npm publish`。
