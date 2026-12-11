# 悬浮球插件化设计（Orb Skin Plugin）

> 状态：设计定稿，待实施
> 日期：2026-12-11
> 目标：把悬浮球的外观与形态变成可分发的插件，宿主只保留行为与兜底

## 1. 为什么做

现状：悬浮球有两套内置实现，都是宿主 React 组件，`orbStyle: "stack" | "radial-stack"` 二选一写死在代码里。

| 问题 | 现状 |
| :--- | :--- |
| 加一套新样式 | 要改宿主代码、加一个联合类型分支、打包新版本 |
| 换外观 | 只能通过主题令牌改颜色，结构/排布/尺寸全写死（两套 CSS 共约 110 处固定 px） |
| 用户自定义形态 | 无入口 |

目标状态：**球的外观与形态由插件提供，行为与数据由宿主提供**。宿主保留一套内置预设做兜底，其余进插件市场。

## 2. 关键决策（已定稿）

| 决策 | 结论 | 原因 |
| :--- | :--- | :--- |
| 插件能否执行 JS | **v1 不支持** | 模板直接挂宿主 DOM，没有脚本隔离；放开等于任意代码执行 |
| 插件能否用 iframe | **不支持** | 命中区域只认 DOM 矩形，iframe 会产生整块点击死区 |
| UI 构成方式 | **插件自写 HTML + 宿主按绑定挂行为** | 不限制插件 UI 构成，功能仍由宿主执行 |
| 功能执行 | 宿主实现，插件只能引用绑定名 | 状态写入（切页、建卡、隐藏）必须留在宿主 |
| 数据展示 | 宿主注入（`repeat` 模板 + 值节点） | 页数是运行期数据，缩略图要从卡片坐标算，插件拿不到 |
| 质量校验 | **不做** | 插件质量由市场与用户选择负责；坏插件用户换掉即可 |
| 加载失败 | 自动回退唯一内置模板 | 这是"没有模板可渲染"，不是质量守卫 |
| 逃生路径 | 托盘 →「打开设置与插件中心」 | 已存在（`lib.rs:334` / `lib.rs:351`），不依赖悬浮球 |
| 设置页「恢复默认按钮」 | **不做** | 用户明确不需要 |

## 3. 回退链

**内置只保留一套**，其余样式一律进市场。

| 层 | 内容 | 来源 | 触发条件 |
| :--- | :--- | :--- | :--- |
| 1 | 用户从市场装的皮肤 | `<安装目录>\plugins\<id>` | `settings.orbStyle` 命中已装插件的 orb 贡献 |
| 2 | **唯一内置兜底** `builtin.orb-stack` | 前端 bundle 里的模板常量（随宿主安装而来，不可卸载） | 层 1 未命中、被禁用、已卸载、模板解析为空 |

内置兜底沿用现有宿主原生组件 `FloatingStack`（不改写成模板，零视觉回归）：它由宿主 React 直接渲染，不走绑定引擎；插件皮肤走绑定引擎。两条路径共用同一份数据（页名、卡片数、布局缩略图）。

### `radial-stack` 的去向

`radial-stack` 不再内置，改为市场插件 `@deckpane/orb-radial`（插件 id `deckpane.orb-radial`）。

当前没有真实用户使用该样式（PR 才合入），因此**不做存量迁移与提示**：`orbStyle` 未命中时静默回退内置 `builtin.orb-stack`，并把存储值改写为内置 id，避免每次启动重复进入回退分支。

## 4. 契约

### 4.1 manifest

```json
"contributes": {
  "orb": {
    "id": "custom.deck-orb",
    "name": "卡片工作区球",
    "entry": "orb.html",
    "css": "orb.css",
    "tokens": "orb.tokens.json"
  }
}
```

| 字段 | 必填 | 说明 |
| :--- | :--- | :--- |
| `id` | 是 | 带厂商前缀，全局唯一；与 `settings.orbStyle` 对应 |
| `name` | 是 | 设置页与市场显示名 |
| `entry` | 是 | 相对插件目录的 HTML 模板，经目录越界校验 |
| `css` | 否 | 皮肤样式，走现有 `sanitize_theme_css` 清洗 |
| `tokens` | 否 | 覆盖 `--td-*` 令牌，格式与主题插件一致 |

旧宿主读到未知字段会忽略（`PluginContributes` 无 `deny_unknown_fields`），因此向前兼容，装到老版本不会崩。

### 4.2 行为绑定（`data-orb`）

宿主在插件模板里按名字找节点并挂行为；**绑定名是宿主行为清单，插件不能新增**。

| 绑定 | 宿主提供的行为 | 缺失时 |
| :--- | :--- | :--- |
| `data-orb="drag"` | 拖拽、位置写回 `settings.orbPosition`、悬停展开 | 球照常渲染，但不跟手 |
| `data-orb="panel"` | 展开/收起、四象限防越界、面板内滚轮翻页 | 面板不展开 |
| `data-orb="actions"` + 子节点 `data-action="<id>"` | 点击执行宿主动作 | 该动作无入口 |
| `data-orb="pager"` + 子节点 `data-pager="prev\|next\|add\|remove"` | 上一页 / 下一页 / 新建空页 / 删除空页 | 该按钮无入口 |
| `data-orb="dots"` | 渲染可点击页码点 | 无页码点 |
| `data-orb="stage"` | 承载 `repeat` 生成的页卡 | 无页面区 |
| `data-orb="page-card"` | 点击切页、双击重命名、当前页态标记 | 无切页能力 |

动作 id 白名单：`new-card` / `cycle-theme` / `align-desktop` / `toggle-hide-all` / `open-settings`。

### 4.3 重复模板

页数运行期才知道（1~4 页），所以页卡用 `<template>` 声明：

```html
<div data-orb="stage">
  <template data-orb-repeat="pages">
    <div data-orb="page-card">
      <span data-orb-value="page-index" data-format="padded"></span>
      <div data-orb-value="thumbnail"></div>
      <span data-orb-value="page-name"></span>
    </div>
  </template>
</div>
```

宿主按页克隆模板，并为每份克隆注入 `data-orb-state="current|auto|empty"` 与页上下文（`data-page`）。

### 4.4 值节点（`data-orb-value`）

只读数据，宿主渲染后写入节点；除 `dots` 外**不产生命中矩形**（装饰再大也不挡桌面点击）。

| 值 | 可用属性 | 输出 |
| :--- | :--- | :--- |
| `page-badge` | — | `1/3` |
| `current-page` / `page-count` | `format="padded"` | `1` / `03` |
| `page-index` | `format="padded"` | `01`（repeat 内） |
| `page-name` | — | `开发工作区` |
| `card-count` | `page="current\|next\|0..3"`、`prefix`、`suffix` | `4` |
| `thumbnail` | `page="current\|next\|0..3"`、`variant="layout\|density"` | 布局缩略图 SVG |
| `dots` | — | 可点击页码点（唯一可交互值节点） |
| `action-label` | `data-action="<id>"` | 动作中文名 |
| `icon` | `name="plus\|theme\|grid\|eye\|gear"` | 宿主图标 |

未知值名渲染为空且不报错。

### 4.5 样式授权

| 允许 | 说明 |
| :--- | :--- |
| 任意 HTML 结构 | 环形、竖列、3D 堆叠、透视、侧挂都由插件决定 |
| 任意 CSS | 位置、尺寸、滤镜、`backdrop-filter`、`@keyframes`、`:has()` |
| 覆盖 `--td-*` | 跟随/脱离主题都行 |
| 装饰节点 | 不产生命中区域，可自由铺开 |

| 禁止 | 原因 |
| :--- | :--- |
| `<script>`、`on*` 事件属性、`<iframe>` | 无隔离，等于任意代码执行 |
| `@import`、外链 `url(http…)`、`expression()` | 现有 CSS 清洗器会剥离 |
| 引用插件目录外的资源 | `resolve_plugin_asset` 防穿越 |
| 新增交互类型 | 宿主没有对应行为，v1 不支持 JS 的必然代价 |

## 5. 实施阶段

| 阶段 | 内容 | 估时 | 行为变化 |
| :--- | :--- | :--- | :--- |
| R1 | 抽 `OrbShell`：拖拽 / 开合方向 / 四象限防越界 / 命中上报 / 滚轮；两套现有组件降级为纯展示 | 1.5 天 | 无 |
| R2 | 绑定引擎：模板加载与清洗、`data-orb` 行为挂载、`repeat`、值节点注入、卸载清理 | 3 天 | 无（尚无插件使用） |
| R3 | `stack` 改写成内置模板常量（`builtin.orb-stack`）；`radial-stack` 改写成插件包 `@deckpane/orb-radial` 放插件库，视觉对齐现有实现 | 2 天 | 未装插件的老用户回退到内置样式 |
| R4 | manifest `contributes.orb` + 注册表 + 回退链 + 切皮肤后 `reportHitRects()` | 1 天 | 设置页出现插件皮肤项；未命中的 `orbStyle` 静默回退并改写存储值 |
| R5 | 市场能力 `capabilities: ["orb"]`、索引与文档、发布 `orb-radial` | 1 天 | 市场新增「悬浮球」筛选维度 |

合计约 **8.5 人日**。

## 6. 风险与对策

| 风险 | 对策 |
| :--- | :--- |
| 插件把球做坏（不可见、不跟手、全屏挡桌面） | 不做校验；逃生路径是托盘 →「打开设置与插件中心」→ 换样式 / 禁用插件 |
| 模板作者误以为能用 JS | 文档与市场详情页醒目标注「悬浮球皮肤仅支持 HTML + CSS」 |
| CSS 改变尺寸后命中矩形过期 | 切皮肤/注入样式/卸载后显式调用 `reportHitRects()` |
| 宿主升级后插件模板失效 | 绑定名作为稳定契约；新增绑定名向后兼容，不改既有语义 |
| 页卡形态被宿主锁死 | `repeat` 模板由插件提供，页卡内部结构完全自定义 |
| 数据变化后样式不更新 | 宿主统一写 `data-orb-state` / `data-value`，插件只写 CSS 响应 |

## 7. 与既有文档的关系

- `docs/EXTENSION-GUIDE.md`：新增「悬浮球皮肤」章节，写清绑定表、值节点表、禁止项（尤其"不支持 JS"）。
- `docs/ARCHITECTURE.md`：不需要新增内置 orb 预设目录（唯一内置模板在前端 bundle 内）。
- `deck-pane-plugins`：README 与 `docs/plugins/*.md` 增加悬浮球分类；索引 `capabilities` 增加 `orb`。
