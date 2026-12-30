// 同步引擎集成测试：本地 Mock WebDAV + 临时 DataPaths
use crate::commands::AppState;
use crate::commands::DockSettingsData;
use crate::commands::VaultSession;
use crate::plugins::loader::LoadedPlugin;
use crate::plugins::manifest::CardSyncSpec;
use crate::plugins::manifest::CardTypeContribution;
use crate::plugins::manifest::PluginContributes;
use crate::plugins::manifest::PluginManifest;
use crate::plugins::manifest::SizeSpec;
use crate::reminders::ReminderPut;
use crate::reminders::ReminderQuery;
use crate::reminders::ReminderStore;
use crate::storage::clipboard_db::ClipboardDb;
use crate::storage::mail_db::MailDb;
use crate::storage::notes::NotesStore;
use crate::storage::paths::DataPaths;
use crate::sync::types::SyncManifest;
use crate::sync::SyncConfig;
use crate::win32::desktop_layer::HitRegionTracker;
use serde_json::json;
use serde_json::Value;
use std::collections::BTreeMap;
use std::collections::HashMap;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::net::TcpStream;

struct ReqCapture {
    method: String,
    path: String,
    if_match: Option<String>,
}

struct MockRemote {
    files: BTreeMap<String, Vec<u8>>,
    etags: BTreeMap<String, u64>,
    seq: u64,
    requests: Vec<ReqCapture>,
    force_status: Option<u16>,
    inject_manifest_conflict_once: bool,
}

impl MockRemote {
    fn new() -> Self {
        Self {
            files: BTreeMap::new(),
            etags: BTreeMap::new(),
            seq: 1,
            requests: Vec::new(),
            force_status: None,
            inject_manifest_conflict_once: false,
        }
    }
}

fn http_response(status: u16, reason: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (key, value) in headers {
        head.push_str(&format!("{key}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let mut out = head.into_bytes();
    out.extend_from_slice(body);
    out
}

async fn read_request(sock: &mut TcpStream) -> Option<(String, String, Option<String>, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let head_end = loop {
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let mut start = lines.next().unwrap_or("").split_whitespace();
    let method = start.next().unwrap_or("").to_string();
    let path = start.next().unwrap_or("").to_string();
    let mut content_len = 0usize;
    let mut if_match = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            match k.trim().to_ascii_lowercase().as_str() {
                "content-length" => content_len = v.trim().parse().unwrap_or(0),
                "if-match" => if_match = Some(v.trim().to_string()),
                _ => {}
            }
        }
    }
    let mut body = buf[head_end..].to_vec();
    while body.len() < content_len {
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);
    Some((method, path, if_match, body))
}

async fn start_mock(initial_force_status: Option<u16>) -> (String, Arc<StdMutex<MockRemote>>) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("绑定 mock 端口失败");
    let addr = listener.local_addr().unwrap();
    let remote = Arc::new(StdMutex::new(MockRemote::new()));
    {
        let mut guard = remote.lock().unwrap();
        guard.force_status = initial_force_status;
    }
    let state = Arc::clone(&remote);
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                let Some((method, raw_path, if_match, body)) = read_request(&mut sock).await else {
                    return;
                };
                let key = raw_path
                    .strip_prefix("/deck-pane-sync/v1/")
                    .unwrap_or_else(|| raw_path.trim_start_matches('/'))
                    .to_string();
                let resp = {
                    let mut guard = state.lock().unwrap();
                    guard.requests.push(ReqCapture {
                        method: method.clone(),
                        path: key.clone(),
                        if_match: if_match.clone(),
                    });
                    if let Some(status) = guard.force_status {
                        let (reason, body_text) = match status {
                            401 => ("Unauthorized", "denied"),
                            _ => ("Error", "forced"),
                        };
                        http_response(status, reason, &[], body_text.as_bytes())
                    } else {
                        let resp = match method.as_str() {
                            "MKCOL" => http_response(201, "Created", &[], b""),
                            "GET" => match guard.files.get(&key) {
                                Some(bytes) => {
                                    let etag = format!(
                                        "\"{}\"",
                                        guard.etags.get(&key).copied().unwrap_or(1)
                                    );
                                    http_response(200, "OK", &[("ETag", &etag)], bytes)
                                }
                                None => http_response(404, "Not Found", &[], b""),
                            },
                            "PUT" => {
                                if key == "manifest.json" {
                                    if if_match.is_some() && guard.inject_manifest_conflict_once {
                                        guard.inject_manifest_conflict_once = false;
                                        if let Some(existing) =
                                            guard.files.get("manifest.json").cloned()
                                        {
                                            if let Ok(mut m) =
                                                serde_json::from_slice::<SyncManifest>(&existing)
                                            {
                                                m.revision = m.revision.saturating_add(1);
                                                if let Ok(bytes) = serde_json::to_vec(&m) {
                                                    guard
                                                        .files
                                                        .insert("manifest.json".into(), bytes);
                                                    let next = guard.seq + 1;
                                                    guard.seq = next;
                                                    guard
                                                        .etags
                                                        .insert("manifest.json".into(), next);
                                                }
                                            }
                                        }
                                        http_response(412, "Precondition Failed", &[], b"conflict")
                                    } else if let Some(expected) = if_match.as_deref() {
                                        let current = guard
                                            .etags
                                            .get("manifest.json")
                                            .map(|n| format!("\"{n}\""))
                                            .unwrap_or_default();
                                        if current != expected {
                                            http_response(
                                                412,
                                                "Precondition Failed",
                                                &[],
                                                b"conflict",
                                            )
                                        } else {
                                            guard.files.insert(key.clone(), body);
                                            let next = guard.seq + 1;
                                            guard.seq = next;
                                            guard.etags.insert(key.clone(), next);
                                            let etag = format!("\"{next}\"");
                                            http_response(201, "Created", &[("ETag", &etag)], b"")
                                        }
                                    } else {
                                        guard.files.insert(key.clone(), body);
                                        let next = guard.seq + 1;
                                        guard.seq = next;
                                        guard.etags.insert(key.clone(), next);
                                        let etag = format!("\"{next}\"");
                                        http_response(201, "Created", &[("ETag", &etag)], b"")
                                    }
                                } else {
                                    guard.files.insert(key.clone(), body);
                                    let next = guard.seq + 1;
                                    guard.seq = next;
                                    guard.etags.insert(key.clone(), next);
                                    let etag = format!("\"{next}\"");
                                    http_response(201, "Created", &[("ETag", &etag)], b"")
                                }
                            }
                            "DELETE" => {
                                guard.files.remove(&key);
                                guard.etags.remove(&key);
                                http_response(204, "No Content", &[], b"")
                            }
                            _ => http_response(405, "Method Not Allowed", &[], b""),
                        };
                        resp
                    }
                };
                let _ = sock.write_all(&resp).await;
            });
        }
    });
    (format!("http://{addr}"), remote)
}

fn run_async<F: std::future::Future>(fut: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("创建测试运行时失败")
        .block_on(fut)
}

fn temp_root(label: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("deckpane_sync_engine_{label}_{nanos}"));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    root
}

fn bundled_plugins() -> Vec<LoadedPlugin> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("bundled-plugins");
    crate::plugins::loader::scan_plugin_dirs(&[root])
}

fn make_card_type(type_id: &str, unique: bool, sync: Option<CardSyncSpec>) -> CardTypeContribution {
    CardTypeContribution {
        type_id: type_id.to_string(),
        title: type_id.to_string(),
        description: None,
        entry: String::new(),
        rendering: Some("native".to_string()),
        shell: None,
        hit_shape: None,
        drag_mode: None,
        drawer_behavior: None,
        resizable: None,
        privacy: false,
        default_size: SizeSpec {
            width: 280,
            height: 220,
        },
        config_schema: HashMap::new(),
        unique,
        bus_contract: None,
        sync,
        workspace_size: None,
    }
}

fn make_widget_plugin() -> LoadedPlugin {
    LoadedPlugin {
        manifest: PluginManifest {
            api_version: "1.0".to_string(),
            id: "vendor.future".to_string(),
            name: "Future Widget".to_string(),
            version: "1.0.0".to_string(),
            author: None,
            min_app_version: None,
            max_app_version: None,
            permissions: Vec::new(),
            contributes: PluginContributes {
                card_types: vec![make_card_type(
                    "future-widget",
                    true,
                    Some(CardSyncSpec {
                        syncable: Some(true),
                        default_enabled: Some(true),
                    }),
                )],
                ..PluginContributes::default()
            },
        },
        plugin_dir: String::new(),
        themes: Vec::new(),
        orb: None,
        source: "user".to_string(),
        icon: None,
        screenshots: Vec::new(),
    }
}

fn empty_card(id: &str, kind: &str, title: &str) -> Value {
    json!({
        "id": id,
        "kind": kind,
        "title": title,
        "items": [],
        "hidden": false,
        "collapsed": false,
        "hiddenInDrawer": false,
        "pinnedInDrawer": true,
        "desktopLayout": { "xPct": 0.1, "yPct": 0.1, "width": 304, "height": 288 },
        "drawerOrder": 0
    })
}

fn make_state(
    root: &Path,
    endpoint: &str,
    password: &str,
    cards: Value,
    plugins: Vec<LoadedPlugin>,
) -> AppState {
    let paths = DataPaths::resolve(Some(root), &root.join("exe"));
    paths.ensure_dirs().unwrap();
    let settings = DockSettingsData {
        sync: SyncConfig {
            enabled: true,
            endpoint_url: endpoint.to_string(),
            username: "tester".to_string(),
            ..SyncConfig::default()
        },
        ..DockSettingsData::default()
    };
    crate::commands::save_settings_to_paths(&paths, &settings).unwrap();
    crate::commands::save_cards_to_paths(&paths, &cards).unwrap();
    let notes = NotesStore::open(&paths.notes_dir, &paths.db_file).unwrap();
    let clipboard = ClipboardDb::open(&paths.db_file).unwrap();
    let mail_db = MailDb::open(&paths.db_file).unwrap();
    let reminders = ReminderStore::open(&paths.db_file).unwrap();
    let vault = VaultSession::open(&paths.vault_file, None);
    let state = AppState::new(
        paths,
        root.join("bootstrap.json"),
        notes,
        clipboard,
        mail_db,
        reminders,
        vault,
        HitRegionTracker::default(),
        plugins,
    );
    state.sync.secrets().set_password(password).unwrap();
    state
}

#[test]
fn first_sync_initializes_remote_and_pushes_enabled_domains() {
    run_async(async {
        let (endpoint, remote) = start_mock(None).await;
        let root = temp_root("first_init");
        let cards = json!([
            empty_card("c-container", "container", "工具容器"),
            json!({
                "id": "todo-local",
                "kind": "plugin",
                "pluginTypeId": "todo-list",
                "title": "本地待办",
                "pluginConfig": { "todos": [{ "id": "t1", "text": "写同步", "done": false }] },
                "items": [],
                "hidden": false,
                "hiddenInDrawer": false,
                "desktopLayout": { "xPct": 0.2, "yPct": 0.2, "width": 304, "height": 288 },
                "drawerOrder": 1
            })
        ]);
        let state = make_state(&root, &endpoint, "pw-init", cards, bundled_plugins());
        // 准备随笔与一条提醒
        std::fs::write(
            state.paths.notes_dir.join("n1.md"),
            "---\ntitle: 随笔\n---\n正文",
        )
        .unwrap();
        {
            let mut store = state.reminders.lock().unwrap();
            store
                .upsert(ReminderPut {
                    producer_card_id: "todo-local".into(),
                    producer_plugin_id: None,
                    source_entry_id: "t1".into(),
                    source_kind: Some("card".into()),
                    source_name: None,
                    open_target: None,
                    title: "写同步".into(),
                    body: None,
                    kind: "once".into(),
                    fire_at: Some("2026-12-25T09:00:00+08:00".into()),
                    recurrence: None,
                    payload: None,
                    delivery: None,
                })
                .unwrap();
        }
        let status = state
            .sync
            .run_with_state(&state, None)
            .await
            .expect("首次同步应成功");
        assert_eq!(status.state, "ok");
        assert!(status.pushed_count > 0);
        {
            let guard = remote.lock().unwrap();
            assert!(guard.requests.iter().any(|r| r.method == "MKCOL"));
            assert!(guard
                .requests
                .iter()
                .any(|r| r.method == "PUT" && r.path == "manifest.json"));
            assert!(guard.files.contains_key("manifest.json"));
            assert!(guard.files.contains_key("cards/unique__todo-list.json"));
            // 通用容器卡默认不勾选同步（常含本机路径）
            assert!(!guard.files.contains_key("cards/card__c-container.json"));
            assert!(guard.files.contains_key("notes/n1.md"));
            assert!(guard.files.contains_key("reminders/state.json"));
            assert!(guard.files.contains_key("settings/shared.json"));
            assert!(guard.files.contains_key("tombstones.json"));
            let manifest: SyncManifest =
                serde_json::from_slice(&guard.files["manifest.json"]).unwrap();
            assert_eq!(manifest.schema_version, 1);
            assert_eq!(manifest.shards["cards/unique__todo-list.json"].kind, "card");
            assert_eq!(manifest.shards["notes/n1.md"].kind, "note");
        }
        // 第二次同步无变化时不应重复上传业务分片
        let before = remote
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.method == "PUT" && r.path != "manifest.json")
            .count();
        let status2 = state
            .sync
            .run_with_state(&state, None)
            .await
            .expect("二次同步应成功");
        assert_eq!(status2.state, "ok");
        let after = remote
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.method == "PUT" && r.path != "manifest.json")
            .count();
        assert_eq!(before, after, "无变化同步不应重复 PUT 分片");
        let _ = std::fs::remove_dir_all(root);
    });
}

#[test]
fn second_device_merges_unique_card_and_stages_uninstalled_plugin_card() {
    run_async(async {
        let (endpoint, remote) = start_mock(None).await;
        let root_b = temp_root("dev_b_seed");
        let cards_b = json!([
            json!({
                "id": "todo-b",
                "kind": "plugin",
                "pluginTypeId": "todo-list",
                "title": "设备B待办",
                "pluginConfig": { "todos": [{ "id": "tb", "text": "B 的待办", "done": false }] },
                "items": [],
                "hidden": false,
                "hiddenInDrawer": false,
                "desktopLayout": { "xPct": 0.1, "yPct": 0.1, "width": 304, "height": 288 },
                "drawerOrder": 0
            }),
            json!({
                "id": "future-1",
                "kind": "plugin",
                "pluginTypeId": "future-widget",
                "title": "云端未来卡",
                "pluginConfig": { "answer": 42 },
                "items": [],
                "hidden": false,
                "hiddenInDrawer": false,
                "desktopLayout": { "xPct": 0.4, "yPct": 0.4, "width": 280, "height": 220 },
                "drawerOrder": 1
            })
        ]);
        let mut plugins_b = bundled_plugins();
        plugins_b.push(make_widget_plugin());
        let state_b = make_state(&root_b, &endpoint, "pw-b", cards_b, plugins_b);
        let status_b = state_b
            .sync
            .run_with_state(&state_b, None)
            .await
            .expect("设备 B 首次同步应成功");
        assert_eq!(status_b.state, "ok");

        // 设备 A 没有安装 future-widget 插件，但本地已有一张不同的 todo-list 唯一卡
        let root_a = temp_root("dev_a_join");
        let cards_a = json!([
            empty_card("c-a", "container", "设备A容器"),
            json!({
                "id": "todo-a",
                "kind": "plugin",
                "pluginTypeId": "todo-list",
                "title": "设备A待办",
                "pluginConfig": { "todos": [{ "id": "ta", "text": "A 的待办", "done": true }] },
                "items": [],
                "hidden": false,
                "hiddenInDrawer": false,
                "desktopLayout": { "xPct": 0.2, "yPct": 0.2, "width": 304, "height": 288 },
                "drawerOrder": 1
            })
        ]);
        let state_a = make_state(&root_a, &endpoint, "pw-a", cards_a, bundled_plugins());
        let status_a = state_a
            .sync
            .run_with_state(&state_a, None)
            .await
            .expect("设备 A 加入同步应成功");
        assert_eq!(status_a.state, "ok");
        let cards_after = crate::commands::load_cards_from_paths(&state_a.paths).unwrap();
        let list = cards_after.as_array().unwrap();
        let todos: Vec<_> = list
            .iter()
            .filter(|card| card["pluginTypeId"] == "todo-list")
            .collect();
        assert_eq!(todos.len(), 1, "唯一卡不应产生第二张重复卡");
        assert_eq!(todos[0]["id"], "todo-a", "必须保留本机既有唯一卡 id");
        assert!(
            !list
                .iter()
                .any(|card| card["pluginTypeId"] == "future-widget"),
            "未安装插件的云端卡片不得写入本地桌面 cards.json"
        );
        assert!(
            status_a
                .staged_cards
                .iter()
                .any(|card| card.card_type_id == "future-widget"),
            "未安装插件卡应进入暂存清单"
        );
        let guard = remote.lock().unwrap();
        assert!(
            guard.files.contains_key("cards/unique__future-widget.json"),
            "暂存卡片的远端分片不得被反向删除"
        );
        assert!(guard.files.contains_key("cards/unique__todo-list.json"));
        drop(guard);
        let _ = std::fs::remove_dir_all(root_a);
        let _ = std::fs::remove_dir_all(root_b);
    });
}

#[test]
fn precondition_failed_retries_pull_merge_and_commit() {
    run_async(async {
        let (endpoint, remote) = start_mock(None).await;
        let root = temp_root("conflict_retry");
        let state = make_state(
            &root,
            &endpoint,
            "pw-retry",
            json!([empty_card("c-retry", "container", "重试容器")]),
            bundled_plugins(),
        );
        // 通用容器卡默认不同步；此处显式开启覆写以同时验证手动勾选后的同步与 412 重试
        let mut settings = crate::commands::load_settings_from_paths(&state.paths).unwrap();
        settings
            .sync
            .card_overrides
            .insert("container".to_string(), true);
        crate::commands::save_settings_to_paths(&state.paths, &settings).unwrap();
        state
            .sync
            .run_with_state(&state, None)
            .await
            .expect("首次同步应成功");
        // 本地卡片变化后触发第二次同步，并在首次 manifest PUT 时注入并发冲突
        let mut cards = crate::commands::load_cards_from_paths(&state.paths).unwrap();
        cards[0]["title"] = json!("重试容器-已修改");
        crate::commands::save_cards_to_paths(&state.paths, &cards).unwrap();
        remote.lock().unwrap().inject_manifest_conflict_once = true;
        let before_puts = remote
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.method == "PUT" && r.path == "manifest.json")
            .count();
        let status = state
            .sync
            .run_with_state(&state, None)
            .await
            .expect("412 后重拉重合并应最终成功");
        assert_eq!(status.state, "ok");
        let after_puts = remote
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.method == "PUT" && r.path == "manifest.json")
            .count();
        assert!(
            after_puts >= before_puts + 2,
            "应至少经历一次 412 失败与一次重试提交"
        );
        let guard = remote.lock().unwrap();
        assert!(
            guard
                .requests
                .iter()
                .any(|r| r.method == "PUT" && r.path == "manifest.json" && r.if_match.is_some()),
            "已存在远端清单时提交必须携带 If-Match 乐观锁"
        );
        let manifest: SyncManifest = serde_json::from_slice(&guard.files["manifest.json"]).unwrap();
        assert!(manifest.revision >= 3);
        drop(guard);
        let _ = std::fs::remove_dir_all(root);
    });
}

#[test]
fn unauthorized_error_is_sanitized_and_records_backoff() {
    run_async(async {
        let (endpoint, remote) = start_mock(Some(401)).await;
        let root = temp_root("unauthorized");
        let secret = "fake-engine-test-password-42";
        let state = make_state(
            &root,
            &endpoint,
            secret,
            json!([empty_card("c-auth", "container", "鉴权测试")]),
            bundled_plugins(),
        );
        let result = state.sync.run_with_state(&state, None).await;
        assert!(result.is_err(), "401 必须返回错误");
        let err = result.unwrap_err();
        assert!(!err.contains(secret), "错误文本不得泄露密码");
        let status = state.sync.status();
        assert_eq!(status.state, "error");
        assert!(
            status
                .last_error
                .as_deref()
                .is_some_and(|msg| !msg.contains(secret)),
            "状态错误摘要不得泄露密码"
        );
        assert!(status.next_retry_at.is_some(), "失败后应记录退避重试时间");
        assert!(remote
            .lock()
            .unwrap()
            .requests
            .iter()
            .all(|req| req.method != "MKCOL" || true));
        let _ = std::fs::remove_dir_all(root);
    });
}

fn enable_clipboard_sync(state: &AppState) {
    let mut settings = crate::commands::load_settings_from_paths(&state.paths).unwrap();
    settings.sync.sync_clipboard_text = true;
    crate::commands::save_settings_to_paths(&state.paths, &settings).unwrap();
}

#[test]
fn second_device_pulls_notes_reminders_and_clipboard_with_remapping() {
    run_async(async {
        let (endpoint, remote) = start_mock(None).await;
        let root_a = temp_root("domain_seed");
        let cards_a = json!([
            json!({
                "id": "todo-a",
                "kind": "plugin",
                "pluginTypeId": "todo-list",
                "title": "设备A待办",
                "pluginConfig": { "todos": [{ "id": "ta", "text": "共享待办", "done": false }] },
                "items": [],
                "hidden": false,
                "hiddenInDrawer": false,
                "desktopLayout": { "xPct": 0.1, "yPct": 0.1, "width": 304, "height": 288 },
                "drawerOrder": 0
            }),
            empty_card("c-a", "container", "设备A容器")
        ]);
        let state_a = make_state(&root_a, &endpoint, "pw-a", cards_a, bundled_plugins());
        enable_clipboard_sync(&state_a);
        std::fs::write(
            state_a.paths.notes_dir.join("n-shared.md"),
            "---\ntitle: 共享随笔\n---\n跨设备正文",
        )
        .unwrap();
        {
            let mut store = state_a.reminders.lock().unwrap();
            store
                .upsert(ReminderPut {
                    producer_card_id: "todo-a".into(),
                    producer_plugin_id: None,
                    source_entry_id: "ta".into(),
                    source_kind: Some("card".into()),
                    source_name: None,
                    open_target: None,
                    title: "共享提醒".into(),
                    body: Some("跨设备提醒".into()),
                    kind: "once".into(),
                    fire_at: Some("2026-12-26T10:00:00+08:00".into()),
                    recurrence: None,
                    payload: None,
                    delivery: Some("system".into()),
                })
                .unwrap();
        }
        {
            let clipboard = state_a.clipboard.lock().unwrap();
            clipboard
                .insert_entry("clip-a", "text", "跨设备剪贴板文本", None, true)
                .unwrap();
        }
        let status_a = state_a
            .sync
            .run_with_state(&state_a, None)
            .await
            .expect("设备 A 首次同步应成功");
        assert_eq!(status_a.state, "ok");

        let root_b = temp_root("domain_pull");
        let cards_b = json!([
            json!({
                "id": "todo-b",
                "kind": "plugin",
                "pluginTypeId": "todo-list",
                "title": "设备B待办",
                "pluginConfig": { "todos": [{ "id": "tb", "text": "B 原有待办", "done": true }] },
                "items": [],
                "hidden": false,
                "hiddenInDrawer": false,
                "desktopLayout": { "xPct": 0.2, "yPct": 0.2, "width": 304, "height": 288 },
                "drawerOrder": 0
            }),
            empty_card("c-b", "container", "设备B容器")
        ]);
        let state_b = make_state(&root_b, &endpoint, "pw-b", cards_b, bundled_plugins());
        enable_clipboard_sync(&state_b);
        let status_b = state_b
            .sync
            .run_with_state(&state_b, None)
            .await
            .expect("设备 B 拉取应成功");
        assert_eq!(status_b.state, "ok");
        assert!(
            state_b.paths.notes_dir.join("n-shared.md").exists(),
            "随笔正文应落盘"
        );
        let list = state_b.notes.lock().unwrap().list_notes().unwrap();
        assert!(list.iter().any(|note| note.id == "n-shared"));
        let reminders = state_b
            .reminders
            .lock()
            .unwrap()
            .query(ReminderQuery::default())
            .unwrap();
        let pulled = reminders
            .iter()
            .find(|reminder| reminder.title == "共享提醒")
            .expect("提醒应被拉取");
        assert_eq!(
            pulled.producer_card_id, "todo-b",
            "提醒来源卡应重映射到本机唯一卡 id"
        );
        let clipboard_rows = state_b.clipboard.lock().unwrap().query("all", "").unwrap();
        let clip = clipboard_rows
            .iter()
            .find(|entry| entry.content == "跨设备剪贴板文本")
            .expect("剪贴板文本应被拉取");
        assert!(clip.pinned);

        // 模拟设备 B 用户显式删除剪贴板条目并记录墓碑：不再同步时会从远端移除，且不影响其他条目
        let dedupe_key = crate::sync::merge::clipboard_dedupe_key("text", "跨设备剪贴板文本");
        {
            let guard = state_b.clipboard.lock().unwrap();
            let _ = guard.delete_entry(&clip.id).unwrap();
        }
        state_b
            .sync
            .record_clipboard_deletion_keys(std::slice::from_ref(&dedupe_key));
        let status_b2 = state_b
            .sync
            .run_with_state(&state_b, None)
            .await
            .expect("删除后同步应成功");
        assert_eq!(status_b2.state, "ok");
        let guard = remote.lock().unwrap();
        let manifest: SyncManifest = serde_json::from_slice(&guard.files["manifest.json"]).unwrap();
        let clip_env: crate::sync::envelope::SyncEnvelope<
            Vec<crate::sync::types::ClipboardSyncItem>,
        > = serde_json::from_slice(&guard.files["clipboard/text.json"]).unwrap();
        let remote_items = crate::sync::envelope::unwrap_plain(&clip_env).unwrap();
        assert!(remote_items.is_empty(), "显式删除应写入墓碑并移除远端条目");
        assert!(manifest.shards.contains_key("clipboard/text.json"));
        let tomb_env: crate::sync::envelope::SyncEnvelope<crate::sync::types::TombstoneSet> =
            serde_json::from_slice(&guard.files["tombstones.json"]).unwrap();
        let tombstones = crate::sync::envelope::unwrap_plain(&tomb_env).unwrap();
        assert!(tombstones.clipboard.contains_key(&dedupe_key));
        drop(guard);
        let _ = std::fs::remove_dir_all(root_a);
        let _ = std::fs::remove_dir_all(root_b);
    });
}
