// 插件清单结构定义与契约校验
use serde::Deserialize;
use serde::Serialize;
use std::collections::HashMap;
use std::path::Component;
use std::path::Path;

/// 插件清单根结构（对应 manifest.json）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub api_version: String,
    pub id: String,
    pub name: String,
    pub version: String,
    pub author: Option<String>,
    /// 兼容性下限：低于该宿主版本的插件会被拒绝安装/灰显
    #[serde(default)]
    pub min_app_version: Option<String>,
    /// 兼容性上限（预留）：只适用于旧宿主的插件
    #[serde(default)]
    pub max_app_version: Option<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub contributes: PluginContributes,
}

/// 插件能力贡献声明
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginContributes {
    #[serde(default)]
    pub themes: Vec<ThemeContribution>,
    #[serde(default)]
    pub card_types: Vec<CardTypeContribution>,
    /// 悬浮球外观：插件只提供 HTML 模板与皮肤 CSS，行为由宿主按 `data-orb` 挂载
    #[serde(default)]
    pub orb: Option<OrbContribution>,
}

/// 主题插件贡献项
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThemeContribution {
    pub id: String,
    pub name: String,
    pub tokens: String,
    pub css: String,
}

/// 卡片类型插件贡献项
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardTypeContribution {
    pub type_id: String,
    pub title: String,
    pub description: Option<String>,
    /// 卡片入口（沙箱卡片必填；原生渲染卡片可留空）
    #[serde(default)]
    pub entry: String,
    /// 渲染形态：`sandbox`（默认，iframe + Bridge）/ `native`（宿主原生组件，如邮箱聚合）
    #[serde(default)]
    pub rendering: Option<String>,
    pub default_size: SizeSpec,
    #[serde(default)]
    pub config_schema: HashMap<String, serde_json::Value>,
    /// 唯一卡片：同一 typeId 只允许存在一张（如桌面整理、待办清单）
    #[serde(default)]
    pub unique: bool,
}

/// 卡片默认尺寸规格
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SizeSpec {
    pub width: u32,
    pub height: u32,
}

/// 悬浮球外观插件贡献项
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrbContribution {
    pub id: String,
    pub name: String,
    /// 相对插件目录的 HTML 模板入口
    pub entry: String,
    /// 可选：皮肤 CSS
    #[serde(default)]
    pub css: Option<String>,
    /// 可选：覆盖 --td-* 令牌的 JSON
    #[serde(default)]
    pub tokens: Option<String>,
}

/// 插件允许声明的最小权限白名单（严禁 vault.read 等高敏权限）
const ALLOWED_PERMISSIONS: &[&str] = &[
    "shell.launch",
    "fs.read",
    "clipboard.read",
    "clipboard.write",
    "net.fetch",
    "system.stats",
    "desktop.icons",
];

/// 校验 orb 资源路径：拒绝绝对路径、盘符与 `..` 段。
///
/// 与安装器解包时的 `sanitize_relative_path` 同口径；这里再做一次是为了让
/// 手工放进插件目录的清单也能在扫描阶段被拦住，而不是等读取资源时才失败。
fn validate_orb_asset_path(field: &str, value: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{field} 不能为空"));
    }
    // 同时按 `/` 与 `\` 切分，保证在任意平台上都能拦住 `..` 段
    if trimmed.split(['/', '\\']).any(|segment| segment == "..") {
        return Err(format!("{field} 不允许包含 `..` 段: {value}"));
    }
    let path = Path::new(trimmed);
    if path.is_absolute()
        || path.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(format!("{field} 必须是插件目录内的相对路径: {value}"));
    }
    Ok(())
}

/// 校验悬浮球外观声明：id 需带厂商前缀，name 限长，资源路径不得越界
fn validate_orb_contribution(orb: &OrbContribution) -> Result<(), String> {
    let id = orb.id.trim();
    if id.is_empty() {
        return Err("orb 的 id 不能为空".to_string());
    }
    if id.chars().count() > 64 {
        return Err(format!("orb 的 id 最长 64 个字符: {id}"));
    }
    if !id
        .chars()
        .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '.' | '_' | '-'))
    {
        return Err(format!("orb 的 id 只允许 [a-z0-9._-]: {id}"));
    }
    // 要求厂商前缀，避免市场里出现 `orb` 这种无归属的裸 id
    if !id.contains('.') {
        return Err(format!("orb 的 id 必须带厂商前缀（形如 vendor.orb）: {id}"));
    }

    let name = orb.name.trim();
    if name.is_empty() {
        return Err(format!("orb {id} 的 name 不能为空"));
    }
    if name.chars().count() > 40 {
        return Err(format!("orb {id} 的 name 最长 40 个字符: {name}"));
    }

    validate_orb_asset_path("entry", &orb.entry).map_err(|err| format!("orb {id} 的 {err}"))?;
    if let Some(css) = &orb.css {
        validate_orb_asset_path("css", css).map_err(|err| format!("orb {id} 的 {err}"))?;
    }
    if let Some(tokens) = &orb.tokens {
        validate_orb_asset_path("tokens", tokens).map_err(|err| format!("orb {id} 的 {err}"))?;
    }
    Ok(())
}

/// 解析并校验插件清单 JSON，确保协议版本与权限白名单合法
pub fn parse_and_validate_manifest(raw: &str) -> Result<PluginManifest, String> {
    let manifest: PluginManifest = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if manifest.api_version != "1.0" {
        return Err(format!("不支持的插件协议版本: {}", manifest.api_version));
    }
    for perm in &manifest.permissions {
        if !ALLOWED_PERMISSIONS.contains(&perm.as_str()) {
            return Err(format!("插件声明了未授权或受禁权限: {perm}"));
        }
    }
    for card_type in &manifest.contributes.card_types {
        let rendering = card_type.rendering.as_deref().unwrap_or("sandbox");
        if rendering != "sandbox" && rendering != "native" {
            return Err(format!(
                "卡片 {} 的渲染形态非法: {rendering}（仅支持 sandbox / native）",
                card_type.type_id
            ));
        }
        if rendering == "sandbox" && card_type.entry.trim().is_empty() {
            return Err(format!("沙箱卡片 {} 未声明入口文件", card_type.type_id));
        }
    }
    if let Some(orb) = &manifest.contributes.orb {
        validate_orb_contribution(orb)?;
    }
    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unsupported_api_version_and_vault_permission() {
        let bad_ver = r#"{"apiVersion":"2.0","id":"a.b","name":"x","version":"1.0.0","permissions":[],"contributes":{}}"#;
        assert!(parse_and_validate_manifest(bad_ver).is_err());

        let bad_perm = r#"{"apiVersion":"1.0","id":"a.b","name":"x","version":"1.0.0","permissions":["vault.read"],"contributes":{}}"#;
        assert!(parse_and_validate_manifest(bad_perm).is_err());
    }

    #[test]
    fn accepts_native_rendering_card_without_entry_and_rejects_missing_sandbox_entry() {
        let native = r#"{
            "apiVersion": "1.0",
            "id": "builtin.mail",
            "name": "邮箱聚合",
            "version": "1.0.0",
            "permissions": ["net.fetch"],
            "contributes": {
                "cardTypes": [{
                    "typeId": "mail",
                    "title": "邮箱聚合",
                    "entry": "",
                    "rendering": "native",
                    "defaultSize": { "width": 352, "height": 384 },
                    "unique": true
                }]
            }
        }"#;
        let parsed = parse_and_validate_manifest(native).expect("原生渲染卡片无需入口文件");
        assert_eq!(
            parsed.contributes.card_types[0].rendering.as_deref(),
            Some("native")
        );

        let missing_entry = r#"{
            "apiVersion": "1.0",
            "id": "demo.card",
            "name": "示例",
            "version": "1.0.0",
            "permissions": [],
            "contributes": {
                "cardTypes": [{
                    "typeId": "demo",
                    "title": "示例卡片",
                    "entry": "",
                    "defaultSize": { "width": 300, "height": 300 }
                }]
            }
        }"#;
        assert!(parse_and_validate_manifest(missing_entry).is_err());

        let bad_rendering = r#"{
            "apiVersion": "1.0",
            "id": "demo.card",
            "name": "示例",
            "version": "1.0.0",
            "permissions": [],
            "contributes": {
                "cardTypes": [{
                    "typeId": "demo",
                    "title": "示例卡片",
                    "entry": "index.html",
                    "rendering": "wasm",
                    "defaultSize": { "width": 300, "height": 300 }
                }]
            }
        }"#;
        assert!(parse_and_validate_manifest(bad_rendering).is_err());
    }

    #[test]
    fn accepts_valid_manifest_with_allowed_permissions() {
        let valid = r#"{
            "apiVersion": "1.0",
            "id": "demo.card",
            "name": "示例插件",
            "version": "1.0.0",
            "permissions": ["fs.read", "net.fetch"],
            "contributes": {}
        }"#;
        let parsed = parse_and_validate_manifest(valid).expect("合法插件清单应通过校验");
        assert_eq!(parsed.id, "demo.card");
        assert_eq!(parsed.api_version, "1.0");
    }

    #[test]
    fn accepts_valid_orb_contribution() {
        let valid = r#"{
            "apiVersion": "1.0",
            "id": "demo.orb-pack",
            "name": "悬浮球皮肤",
            "version": "1.0.0",
            "permissions": [],
            "contributes": {
                "orb": {
                    "id": "demo.deck-orb",
                    "name": "卡片工作区球",
                    "entry": "orb/orb.html",
                    "css": "orb/orb.css",
                    "tokens": "orb/tokens.json"
                }
            }
        }"#;
        let parsed = parse_and_validate_manifest(valid).expect("合法 orb 声明应通过校验");
        let orb = parsed.contributes.orb.expect("应解析出 orb 声明");
        assert_eq!(orb.id, "demo.deck-orb");
        assert_eq!(orb.name, "卡片工作区球");
        assert_eq!(orb.entry, "orb/orb.html");
        assert_eq!(orb.css.as_deref(), Some("orb/orb.css"));
        assert_eq!(orb.tokens.as_deref(), Some("orb/tokens.json"));
    }

    #[test]
    fn rejects_orb_id_without_vendor_prefix() {
        let no_prefix = r#"{
            "apiVersion": "1.0",
            "id": "demo.orb-pack",
            "name": "悬浮球皮肤",
            "version": "1.0.0",
            "permissions": [],
            "contributes": {
                "orb": {
                    "id": "deck-orb",
                    "name": "卡片工作区球",
                    "entry": "orb.html"
                }
            }
        }"#;
        let err = parse_and_validate_manifest(no_prefix).expect_err("无厂商前缀的 orb id 必须被拒");
        assert!(
            err.contains("厂商前缀"),
            "错误信息应说明厂商前缀要求: {err}"
        );

        // 大写字母同样不在 [a-z0-9._-] 白名单内
        let bad_chars = no_prefix.replace("deck-orb", "Demo.Deck-Orb");
        assert!(parse_and_validate_manifest(&bad_chars).is_err());
    }

    #[test]
    fn rejects_orb_entry_with_parent_dir() {
        let traversal = r#"{
            "apiVersion": "1.0",
            "id": "demo.orb-pack",
            "name": "悬浮球皮肤",
            "version": "1.0.0",
            "permissions": [],
            "contributes": {
                "orb": {
                    "id": "demo.deck-orb",
                    "name": "卡片工作区球",
                    "entry": "../other/orb.html"
                }
            }
        }"#;
        let err = parse_and_validate_manifest(traversal).expect_err("含 `..` 的 entry 必须被拒");
        assert!(err.contains(".."), "错误信息应说明越界路径: {err}");
        assert!(err.contains("entry"), "错误信息应指明字段: {err}");
    }

    #[test]
    fn rejects_orb_asset_paths_outside_plugin_dir() {
        let base = r#"{
            "apiVersion": "1.0",
            "id": "demo.orb-pack",
            "name": "悬浮球皮肤",
            "version": "1.0.0",
            "permissions": [],
            "contributes": {
                "orb": {
                    "id": "demo.deck-orb",
                    "name": "卡片工作区球",
                    "entry": "orb.html"
                }
            }
        }"#;

        // css 绝对路径
        let css_abs = base.replace(
            r#""entry": "orb.html""#,
            r#""entry": "orb.html", "css": "C:/evil/orb.css""#,
        );
        let err = parse_and_validate_manifest(&css_abs).expect_err("绝对路径 css 必须被拒");
        assert!(err.contains("css"), "错误信息应指明 css 字段: {err}");

        // tokens 目录穿越
        let tokens_traversal = base.replace(
            r#""entry": "orb.html""#,
            r#""entry": "orb.html", "tokens": "orb/../../tokens.json""#,
        );
        let err =
            parse_and_validate_manifest(&tokens_traversal).expect_err("含 `..` 的 tokens 必须被拒");
        assert!(err.contains("tokens"), "错误信息应指明 tokens 字段: {err}");

        // 空 name
        let empty_name = base.replace(r#""name": "卡片工作区球""#, r#""name": "   ""#);
        assert!(parse_and_validate_manifest(&empty_name).is_err());
    }

    #[test]
    fn ignores_unknown_orb_fields_for_forward_compatibility() {
        // 旧宿主读到新增字段必须忽略而不是报错；这里用 serde 默认行为兜底
        let future = r#"{
            "apiVersion": "1.0",
            "id": "demo.orb-pack",
            "name": "悬浮球皮肤",
            "version": "1.0.0",
            "permissions": [],
            "contributes": {
                "orbMotions": ["spin"],
                "orb": {
                    "id": "demo.deck-orb",
                    "name": "卡片工作区球",
                    "entry": "orb.html",
                    "futureFlag": true,
                    "motion": { "kind": "spin" }
                }
            }
        }"#;
        let parsed = parse_and_validate_manifest(future).expect("未知字段不应导致解析失败");
        assert_eq!(
            parsed.contributes.orb.as_ref().map(|orb| orb.id.as_str()),
            Some("demo.deck-orb")
        );
    }
}
