//! 工作区文件名检索。目录索引与本机服务分开，不接受插件指定的扫描路径。
#[cfg(windows)]
mod everything;
#[cfg(windows)]
mod windows_search;
use std::collections::VecDeque;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Emitter;

const MAX_ITEMS: usize = 50_000;
const MAX_BYTES: usize = 6 * 1024 * 1024;
const SCAN_TIME: Duration = Duration::from_secs(4);
const PICK_TIME: Duration = Duration::from_secs(120);
const MAX_HITS: usize = 30;

#[derive(Clone, serde::Serialize)]
pub struct Entry {
    path: String,
    folder: bool,
}

struct WorkspaceFileIndex {
    root: String,
    partial: bool,
    entries: Vec<Entry>,
}

#[derive(serde::Serialize)]
pub struct IndexSummary {
    root: String,
    count: usize,
    partial: bool,
}

// 原始索引与规范化路径只在本机进程中存活。查询线程借用快照，不阻塞用户重选或清除。
struct DirectorySnapshot {
    index: WorkspaceFileIndex,
    paths: Vec<String>,
}

fn normalize(text: &str) -> String {
    text.replace('\\', "/").to_lowercase()
}

impl DirectorySnapshot {
    fn new(index: WorkspaceFileIndex) -> Self {
        let paths = index.entries.iter().map(|e| normalize(&e.path)).collect();
        Self { index, paths }
    }

    fn summary(&self) -> IndexSummary {
        IndexSummary {
            root: self.index.root.clone(),
            count: self.index.entries.len(),
            partial: self.index.partial,
        }
    }

    fn search(&self, text: &str) -> Vec<Entry> {
        let key = normalize(text.trim());
        if key.is_empty() {
            return vec![];
        }
        let tokens: Vec<&str> = key.split_whitespace().take(16).collect();
        let mut groups: [Vec<&Entry>; 4] = std::array::from_fn(|_| Vec::new());
        for (entry, path) in self.index.entries.iter().zip(&self.paths) {
            if !tokens.iter().all(|token| path.contains(*token)) {
                continue;
            }
            let name = path.rsplit('/').next().unwrap_or_default();
            let rank = if name == key {
                0
            } else if name.starts_with(&key) {
                1
            } else if tokens.iter().all(|token| name.contains(*token)) {
                2
            } else {
                3
            };
            if groups[rank].len() < MAX_HITS {
                groups[rank].push(entry);
            }
            if groups[0].len() == MAX_HITS {
                break;
            }
        }
        groups
            .into_iter()
            .flatten()
            .take(MAX_HITS)
            .cloned()
            .collect()
    }
}

#[derive(Default)]
struct DirectoryState {
    generation: u64,
    snapshot: Option<Arc<DirectorySnapshot>>,
}

impl DirectoryState {
    fn invalidate(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.generation
    }

    fn publish(&mut self, generation: u64, snapshot: DirectorySnapshot) -> Result<(), String> {
        if self.generation != generation {
            return Err("本次目录选择已失效".into());
        }
        self.snapshot = Some(Arc::new(snapshot));
        Ok(())
    }

    fn clear(&mut self) {
        self.invalidate();
        self.snapshot = None;
    }
}

fn directory() -> Result<std::sync::MutexGuard<'static, DirectoryState>, String> {
    static STATE: Mutex<DirectoryState> = Mutex::new(DirectoryState {
        generation: 0,
        snapshot: None,
    });
    STATE.lock().map_err(|_| "目录索引暂不可用".to_string())
}

fn search_directory(text: &str) -> Result<Vec<Entry>, String> {
    let snapshot = directory()?
        .snapshot
        .clone()
        .ok_or("请先在全局设置中选择目录")?;
    let hits = snapshot.search(text);
    if !directory()?
        .snapshot
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, &snapshot))
    {
        return Err("目录索引已变更，请重新搜索".into());
    }
    Ok(hits)
}

fn excluded(meta: &fs::Metadata) -> bool {
    if meta.is_symlink() || !(meta.is_file() || meta.is_dir()) {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // 跳过隐藏、系统文件及重解析点（包括目录联接和云占位符）。
        meta.file_attributes() & (0x02 | 0x04 | 0x400) != 0
    }
    #[cfg(not(windows))]
    false
}

fn scan(root: &Path, limit: usize) -> Result<WorkspaceFileIndex, String> {
    let deadline = Instant::now() + SCAN_TIME;
    let denied = "请选择可访问的本机普通子目录";
    if !root.is_absolute() || root.parent().is_none() || root.to_str().is_none() {
        return Err(denied.into());
    }
    #[cfg(windows)]
    if !matches!(
        root.components().next(),
        Some(std::path::Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_))
    ) {
        return Err(denied.into());
    }
    let mut result = WorkspaceFileIndex {
        root: root.display().to_string(),
        partial: false,
        entries: Vec::new(),
    };
    let mut queue = VecDeque::from([root.to_owned()]);
    let mut bytes = 0;
    while let Some(dir) = queue.pop_front() {
        if Instant::now() >= deadline {
            result.partial = true;
            break;
        }
        // 再次确认待访问目录，避免沿已替换为联接的子目录继续遍历。
        let readable = fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir() && !excluded(&m));
        let Some(children) = readable.then(|| fs::read_dir(&dir).ok()).flatten() else {
            if dir == root {
                return Err(denied.into());
            }
            result.partial = true;
            continue;
        };
        for entry in children {
            if result.entries.len() >= limit || Instant::now() >= deadline {
                result.partial = true;
                return Ok(result);
            }
            let Ok(entry) = entry else {
                result.partial = true;
                continue;
            };
            let Ok(meta) = entry.metadata() else {
                result.partial = true;
                continue;
            };
            if excluded(&meta) {
                continue;
            }
            let path = entry.path();
            let Some(name) = path.to_str() else {
                result.partial = true;
                continue;
            };
            let folder = meta.is_dir();
            if folder
                && matches!(
                    entry.file_name().to_str(),
                    Some(".git" | "node_modules" | "target")
                )
            {
                continue;
            }
            bytes += name.len();
            if bytes > MAX_BYTES {
                result.partial = true;
                return Ok(result);
            }
            result.entries.push(Entry {
                path: name.to_owned(),
                folder,
            });
            if folder {
                queue.push_back(path);
            }
        }
    }
    Ok(result)
}

fn require_settings(label: &str) -> Result<(), String> {
    if label != "settings" {
        return Err("仅允许全局设置管理目录索引".into());
    }
    Ok(())
}

async fn select_directory(
    window: tauri::WebviewWindow,
) -> Result<Option<DirectorySnapshot>, String> {
    let title = "允许已授权工作区搜索此目录及子目录中的文件名与路径（本次会话）";
    let Some(root) = super::desktop_shell::pick_directory(window, Some(title.into()), None).await?
    else {
        return Ok(None);
    };
    tokio::task::spawn_blocking(move || {
        scan(Path::new(&root), MAX_ITEMS)
            .map(DirectorySnapshot::new)
            .map(Some)
    })
    .await
    .map_err(|_| "文件索引任务中断".to_string())?
}

#[tauri::command]
pub async fn pick_workspace_file_index(
    window: tauri::WebviewWindow,
) -> Result<Option<IndexSummary>, String> {
    require_settings(window.label())?;
    static PICKER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = PICKER.try_acquire().map_err(|_| "请先完成目录选择")?;
    let generation = directory()?.invalidate();
    let Some(snapshot) = tokio::time::timeout(PICK_TIME, select_directory(window.clone()))
        .await
        .map_err(|_| "选择目录超时，请重试")??
    else {
        return Ok(None);
    };
    let summary = snapshot.summary();
    directory()?.publish(generation, snapshot)?;
    let _ = window.emit_to("desktop", "search:index-changed", ());
    Ok(Some(summary))
}

#[tauri::command]
pub fn clear_workspace_file_index(window: tauri::WebviewWindow) -> Result<(), String> {
    require_settings(window.label())?;
    directory()?.clear();
    let _ = window.emit_to("desktop", "search:index-changed", ());
    Ok(())
}

#[tauri::command]
pub fn workspace_file_index_status(
    window: tauri::WebviewWindow,
) -> Result<Option<IndexSummary>, String> {
    require_settings(window.label())?;
    Ok(directory()?
        .snapshot
        .as_ref()
        .map(|snapshot| snapshot.summary()))
}

fn query_allowed(label: &str, engine: &str, query: &str) -> bool {
    label == "desktop"
        || (label == "settings" && query.is_empty() && matches!(engine, "everything" | "windows"))
}

/// 空查询只探测本机接口。结果由宿主再次校验，沙箱不能指定任意服务或命令。
#[tauri::command]
pub async fn query_workspace_engine(
    window: tauri::WebviewWindow,
    engine: String,
    query: String,
) -> Result<Vec<Entry>, String> {
    if !query_allowed(window.label(), &engine, &query) {
        return Err("仅允许桌面工作区使用本机检索".into());
    }
    if query.chars().count() > 256 || query.chars().any(char::is_control) {
        return Err("请输入不超过 256 字的搜索词".into());
    }
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let permit = SLOTS
        .try_acquire()
        .map_err(|_| "本机搜索繁忙，请稍后重试")?;
    let job = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        run_engine(&engine, query.trim())
    });
    tokio::time::timeout(Duration::from_millis(2500), job)
        .await
        .map_err(|_| "本机搜索超时")?
        .map_err(|_| "本机搜索中断")?
}

fn run_engine(engine: &str, text: &str) -> Result<Vec<Entry>, String> {
    match engine {
        "folder" => search_directory(text),
        #[cfg(windows)]
        "everything" => {
            if !text.is_empty() {
                return everything::query(text);
            }
            if everything::available() {
                Ok(vec![])
            } else {
                Err("Everything 后台未运行".into())
            }
        }
        #[cfg(windows)]
        "windows" => {
            if !text.is_empty() {
                return windows_search::query(text);
            }
            if windows_search::available() {
                Ok(vec![])
            } else {
                Err("Windows Search 索引不可用".into())
            }
        }
        _ => Err("当前平台不支持该搜索服务".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(paths: &[&str]) -> DirectorySnapshot {
        DirectorySnapshot::new(WorkspaceFileIndex {
            root: r"D:\资料".into(),
            partial: false,
            entries: paths
                .iter()
                .map(|name| Entry {
                    path: format!(r"D:\资料\{name}"),
                    folder: *name == "设计",
                })
                .collect(),
        })
    }

    #[test]
    fn only_settings_manages_index_and_only_desktop_queries_files() {
        assert!(require_settings("settings").is_ok());
        assert!(require_settings("desktop").is_err());
        assert!(query_allowed("settings", "everything", ""));
        assert!(query_allowed("settings", "windows", ""));
        assert!(!query_allowed("settings", "windows", "txt"));
        assert!(!query_allowed("settings", "folder", ""));
        assert!(!query_allowed("drawer", "everything", ""));
        assert!(query_allowed("desktop", "folder", "文档"));
    }

    #[test]
    fn directory_ranks_names_before_paths_and_supports_mixed_separators() {
        let data = sample(&[r"设计\往期.TXT", "新设计.md", "设计说明.md", "设计"]);
        assert!(data.search("  ").is_empty());
        let hits = data.search("设计");
        assert_eq!(hits.len(), 4);
        assert!(hits[0].folder);
        assert!(hits[1].path.ends_with("设计说明.md"));
        assert!(hits[2].path.ends_with("新设计.md"));
        assert!(hits[3].path.ends_with("往期.TXT"));
        assert_eq!(data.search("D:/资料/设计 往期.txt").len(), 1);
        let many = sample(&["demo.exe"; 50]);
        assert_eq!(many.search("DEMO").len(), MAX_HITS);
    }

    #[test]
    fn cancel_keeps_snapshot_and_clear_invalidates_pending_selection() {
        let mut state = DirectoryState::default();
        let request = state.invalidate();
        state.publish(request, sample(&["旧资料"])).unwrap();
        let pending = state.invalidate();
        let summary = state.snapshot.as_ref().unwrap().summary();
        assert_eq!(summary.count, 1);
        assert_eq!(summary.root, r"D:\资料");
        state.clear();
        assert!(state.publish(pending, sample(&["新资料"])).is_err());
        assert!(state.snapshot.is_none());
    }

    #[test]
    fn indexes_names_recursively_and_reports_truncation() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let index = scan(&root, MAX_ITEMS).unwrap();
        assert!(index
            .entries
            .iter()
            .any(|e| e.folder && Path::new(&e.path).ends_with("commands")));
        assert!(index
            .entries
            .iter()
            .any(|e| !e.folder && Path::new(&e.path).ends_with("commands/workspace_search.rs")));
        let limited = scan(&root, 1).unwrap();
        assert!(limited.partial);
        assert_eq!(limited.entries.len(), 1);
    }

    #[test]
    fn rejects_files_relative_paths_and_volume_roots() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        assert!(scan(&root.join("Cargo.toml"), 1).is_err());
        assert!(scan(Path::new("."), 1).is_err());
        assert!(scan(root.ancestors().last().unwrap(), 1).is_err());
    }
}
