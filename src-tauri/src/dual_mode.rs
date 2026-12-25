// 双态展现形式、虚拟桌面固定与桌面布局模式运行时协调模块
// 从 lib.rs 外置，保持应用入口文件仅做极简接线
use crate::commands;
use crate::commands::AppState;
use crate::commands::DualModeStyle;
use crate::win32::desktop_overlay::DesktopOverlayKind;
use crate::RuntimeHandles;
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use tauri::AppHandle;
use tauri::Emitter;
use tauri::Manager;

/// 读取当前生效的双态展现形式（默认侧边抽屉）
pub fn current_dual_mode_style(app: &AppHandle) -> DualModeStyle {
    app.try_state::<AppState>()
        .and_then(|state| commands::load_settings_from_paths(&state.paths).ok())
        .map(|settings| settings.dual_mode_style)
        .unwrap_or(DualModeStyle::Drawer)
}

/// 切换桌面画布是否固定到所有 Windows 虚拟桌面（后台线程异步执行 COM 调用，避免阻塞主循环）
pub fn apply_virtual_desktop_pinning(app: &AppHandle, pinned: bool) {
    let Some(desktop_win) = app.get_webview_window("desktop") else {
        return;
    };
    #[cfg(windows)]
    if let Ok(hwnd) = desktop_win.hwnd() {
        let hwnd_raw = hwnd.0 as isize;
        std::thread::spawn(move || {
            if let Err(err) =
                crate::win32::virtual_desktop::set_window_pinned_all_desktops(hwnd_raw, pinned)
            {
                eprintln!("[virtual-desktop] 更新全桌面固定状态({pinned})失败: {err}");
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = (desktop_win, pinned);
    }
}

/// 设置桌面态顶层覆盖模式（复用同一个 desktop 窗口切换 Win32 Z 序，不新建任何悬浮实例）
pub fn set_desktop_overlay_kind(
    app: &AppHandle,
    kind: DesktopOverlayKind,
    restore_focus: bool,
) -> Result<(), String> {
    let Some(handles_state) = app.try_state::<Mutex<RuntimeHandles>>() else {
        return Err("运行时句柄未就绪".to_string());
    };
    let (changed, hit_tracker) = {
        let handles = handles_state
            .lock()
            .map_err(|_| "运行时句柄锁已损坏".to_string())?;
        let Some(layer) = handles.desktop_layer.as_ref() else {
            return Err("桌面画布尚未初始化".to_string());
        };
        let prev = layer.overlay_kind();
        handles.overlay_kind.store(kind.as_u8(), Ordering::Release);
        layer.set_overlay_kind(kind, restore_focus);
        // 退出覆盖态时重新把原生边缘触发条置回最顶层，防止此前被置顶桌面画布压在下方
        if !kind.is_active() {
            if let Some(edge) = handles.edge_handle.as_ref() {
                edge.raise_topmost();
            }
        }
        let tracker = app
            .try_state::<AppState>()
            .map(|state| state.hit_tracker.clone());
        (prev != kind, tracker)
    };
    if let Some(tracker) = hit_tracker {
        if !kind.is_active() {
            tracker.set_outside_click_armed(false);
        }
        tracker.notify_sync();
    }
    if changed {
        let _ = app.emit_to(
            "desktop",
            "desktop:overlay-mode-changed",
            kind.as_event_name(),
        );
        let _ = app.emit_to("desktop", "desktop:overlay-changed", kind.is_active());
    }
    Ok(())
}

/// 兼容入口：按布尔值切换手动全屏覆盖态或返回桌面层（退出时自动归还焦点给上一个应用）
pub fn set_desktop_overlay_mode(app: &AppHandle, enabled: bool) -> Result<(), String> {
    set_desktop_overlay_kind(
        app,
        if enabled {
            DesktopOverlayKind::Manual
        } else {
            DesktopOverlayKind::None
        },
        !enabled,
    )
}

/// 响应低级鼠标钩子的「点击背后暴露工具元素」轻量置顶预览请求
pub fn handle_card_peek_signal(app: &AppHandle, enter: bool) {
    if enter {
        if current_dual_mode_style(app) != DualModeStyle::Overlay {
            return;
        }
        let _ = set_desktop_overlay_kind(app, DesktopOverlayKind::CardPeek, false);
    } else {
        let should_exit = app
            .try_state::<Mutex<RuntimeHandles>>()
            .and_then(|s| {
                s.lock()
                    .ok()
                    .map(|h| h.overlay_kind.load(Ordering::Acquire))
            })
            .map(|raw| {
                matches!(
                    DesktopOverlayKind::from_u8(raw),
                    DesktopOverlayKind::CardPeek
                )
            })
            .unwrap_or(false);
        if should_exit {
            // 用户已点击其他应用或空白桌面，退出时绝不抢夺焦点回旧窗口
            let _ = set_desktop_overlay_kind(app, DesktopOverlayKind::None, false);
        }
    }
}

/// 切换桌面态顶层覆盖模式并返回最新状态
pub fn toggle_desktop_overlay_mode(app: &AppHandle) -> Result<bool, String> {
    let next = {
        let Some(handles_state) = app.try_state::<Mutex<RuntimeHandles>>() else {
            return Err("运行时句柄未就绪".to_string());
        };
        let handles = handles_state
            .lock()
            .map_err(|_| "运行时句柄锁已损坏".to_string())?;
        !DesktopOverlayKind::from_u8(handles.overlay_kind.load(Ordering::Acquire)).is_active()
    };
    set_desktop_overlay_mode(app, next)?;
    Ok(next)
}

/// 统一双态入口切换：根据设置分流到「侧边抽屉」或「桌面态置顶覆盖」
pub fn trigger_dual_mode_toggle(app: &AppHandle, centered_drawer: bool) {
    match current_dual_mode_style(app) {
        DualModeStyle::Drawer => {
            let res = if centered_drawer {
                commands::toggle_centered_drawer(app)
            } else {
                commands::toggle_drawer_window(app).map(|_| ())
            };
            if let Err(err) = res {
                eprintln!("切换抽屉失败：{err}");
            }
        }
        DualModeStyle::Overlay => {
            if let Err(err) = toggle_desktop_overlay_mode(app) {
                eprintln!("切换桌面态覆盖失败：{err}");
            }
        }
    }
}
