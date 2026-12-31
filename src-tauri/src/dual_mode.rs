// 双态展现形式、虚拟桌面固定与桌面布局模式运行时协调模块
// 从 lib.rs 外置，保持应用入口文件仅做极简接线
use crate::commands;
use crate::commands::AppState;
use crate::commands::DualModeStyle;
use crate::win32::desktop_overlay::DesktopOverlayKind;
use crate::RuntimeHandles;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;
use tauri::AppHandle;
use tauri::Emitter;
use tauri::Manager;

/// 内部系统弹窗（如 Windows Hello）暂停失焦自动收起的最大租约（毫秒），防止外部 API 挂死导致状态永不恢复
const AUTO_HIDE_SUSPEND_TTL_MS: u64 = 120_000;

/// 覆盖态异步切换宽限期（毫秒）：`PostMessageW(WM_APP_SET_OVERLAY)` 执行前不触发真值核验回写，防止竞态乒乓闪烁
const OVERLAY_TRANSITION_GRACE_MS: u64 = 800;

static AUTO_HIDE_SUSPEND_COUNT: AtomicUsize = AtomicUsize::new(0);
static AUTO_HIDE_SUSPEND_DEADLINE_MS: AtomicU64 = AtomicU64::new(0);
static LAST_OVERLAY_TRANSITION_MS: AtomicU64 = AtomicU64::new(0);
static OVERLAY_EMIT_LOCK: Mutex<()> = Mutex::new(());

/// 串行读取当前权威 `overlay_kind` 并广播至前端，杜绝多线程并发释放锁后乱序覆盖状态
pub fn emit_current_overlay_kind(app: &AppHandle) {
    let _serial = OVERLAY_EMIT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let kind = app
        .try_state::<Mutex<RuntimeHandles>>()
        .and_then(|s| {
            s.lock()
                .ok()
                .map(|h| DesktopOverlayKind::from_u8(h.overlay_kind.load(Ordering::Acquire)))
        })
        .unwrap_or(DesktopOverlayKind::None);
    let _ = app.emit_to(
        "desktop",
        "desktop:overlay-mode-changed",
        kind.as_event_name(),
    );
    let _ = app.emit_to("desktop", "desktop:overlay-changed", kind.is_active());
}

/// 判断当内存状态已为目标覆盖态时是否仍需补发 `WM_APP_SET_OVERLAY`（用于失配自愈重试）
fn should_reapply_active_overlay(
    prev: DesktopOverlayKind,
    target: DesktopOverlayKind,
    in_flight: bool,
    truly_topmost: bool,
) -> bool {
    prev == target && target.is_active() && !in_flight && !truly_topmost
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// RAII 租约守卫：在主动发起会短暂抢走焦点的系统弹窗（如 Windows Hello）期间暂停失焦自动收起
pub struct AutoHideGuard {
    released: bool,
}

impl Drop for AutoHideGuard {
    fn drop(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        // 饱和减法防止 TTL 自愈归零后发生 usize 下溢；显式 CAS 循环兼容新旧 Rust 版本（避免 fetch_update 弃用告警）
        let mut current = AUTO_HIDE_SUSPEND_COUNT.load(Ordering::Acquire);
        let prev = loop {
            let next = current.saturating_sub(1);
            match AUTO_HIDE_SUSPEND_COUNT.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(observed) => break observed,
                Err(observed) => current = observed,
            }
        };
        if prev <= 1 {
            AUTO_HIDE_SUSPEND_DEADLINE_MS.store(0, Ordering::Release);
        }
    }
}

/// 申请一次暂停自动收起租约（返回守卫在作用域结束或异常退出时自动归零）
pub fn suspend_auto_hide() -> AutoHideGuard {
    let deadline = now_epoch_ms().saturating_add(AUTO_HIDE_SUSPEND_TTL_MS);
    AUTO_HIDE_SUSPEND_DEADLINE_MS.fetch_max(deadline, Ordering::AcqRel);
    AUTO_HIDE_SUSPEND_COUNT.fetch_add(1, Ordering::AcqRel);
    AutoHideGuard { released: false }
}

/// 判断当前是否处于内部系统弹窗租约期内（带 TTL 自愈保护，绝不会永久卡死）
pub fn is_auto_hide_suspended() -> bool {
    is_auto_hide_suspended_at(now_epoch_ms())
}

fn is_auto_hide_suspended_at(now_ms: u64) -> bool {
    if AUTO_HIDE_SUSPEND_COUNT.load(Ordering::Acquire) == 0 {
        return false;
    }
    let deadline = AUTO_HIDE_SUSPEND_DEADLINE_MS.load(Ordering::Acquire);
    if now_ms >= deadline {
        // 租约已超时，主动自愈归零避免状态机卡死
        AUTO_HIDE_SUSPEND_COUNT.store(0, Ordering::Release);
        AUTO_HIDE_SUSPEND_DEADLINE_MS.store(0, Ordering::Release);
        return false;
    }
    true
}

/// 统一判定前台窗口切换时是否应该自动退出覆盖态（单点收口，不再散落多处猜焦点）
pub fn should_exit_overlay_on_foreground(
    is_desktop: bool,
    is_popup_menu: bool,
    auto_hide_suspended: bool,
) -> bool {
    !is_desktop && !is_popup_menu && !auto_hide_suspended
}

/// 判断当前是否仍处于 `WM_APP_SET_OVERLAY` 异步切换宽限期内
fn is_overlay_transition_in_flight(now_ms: u64, last_ms: u64) -> bool {
    last_ms != 0 && now_ms.saturating_sub(last_ms) < OVERLAY_TRANSITION_GRACE_MS
}

/// 核验缓存 `overlay_kind` 与真实 Win32 `WS_EX_TOPMOST` 是否一致；
/// - 处于 800ms 异步切换宽限期内时直接信任内存状态，防止 `None ↔ Manual` 竞态乒乓；
/// - 若确认脱节，仅修正内存标志并通知前端，绝不抢发 `WM_APP_SET_OVERLAY(0)` 覆盖紧随其后的唤起消息。
pub fn reconcile_overlay_kind_with_win32(app: &AppHandle) -> DesktopOverlayKind {
    let Some(handles_state) = app.try_state::<Mutex<RuntimeHandles>>() else {
        return DesktopOverlayKind::None;
    };
    let (current, healed) = {
        let Ok(handles) = handles_state.lock() else {
            return DesktopOverlayKind::None;
        };
        let raw_kind = DesktopOverlayKind::from_u8(handles.overlay_kind.load(Ordering::Acquire));
        if !raw_kind.is_active() {
            return DesktopOverlayKind::None;
        }
        let last_ms = LAST_OVERLAY_TRANSITION_MS.load(Ordering::Acquire);
        if is_overlay_transition_in_flight(now_epoch_ms(), last_ms) {
            return raw_kind;
        }
        let truly_topmost =
            crate::win32::desktop_layer::is_window_topmost(handles.desktop_hwnd_raw);
        if truly_topmost {
            (raw_kind, false)
        } else {
            handles
                .overlay_kind
                .store(DesktopOverlayKind::None.as_u8(), Ordering::Release);
            (DesktopOverlayKind::None, true)
        }
    };
    if healed {
        emit_current_overlay_kind(app);
    }
    current
}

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
        let last_ms = LAST_OVERLAY_TRANSITION_MS.load(Ordering::Acquire);
        let in_flight = is_overlay_transition_in_flight(now_epoch_ms(), last_ms);
        let truly_topmost = if prev == kind && kind.is_active() && !in_flight {
            crate::win32::desktop_layer::is_window_topmost(handles.desktop_hwnd_raw)
        } else {
            true
        };
        let reapply = should_reapply_active_overlay(prev, kind, in_flight, truly_topmost);
        if prev == kind && !reapply {
            // 幂等保护：状态未变化且真实置顶一致时不重复投递 WM_APP_SET_OVERLAY
            return Ok(());
        }
        LAST_OVERLAY_TRANSITION_MS.store(now_epoch_ms(), Ordering::Release);
        handles.overlay_kind.store(kind.as_u8(), Ordering::Release);
        layer.set_overlay_kind(kind, restore_focus);
        // 退出覆盖态时由 apply_overlay_z_order 在 HWND_NOTOPMOST + ensure_desktop_above_shell 完成后严格按序重申边缘热区置顶
        let tracker = app
            .try_state::<AppState>()
            .map(|state| state.hit_tracker.clone());
        (prev != kind || reapply, tracker)
    };
    if let Some(tracker) = hit_tracker {
        if !kind.is_active() {
            tracker.set_outside_click_armed(false);
        }
        tracker.notify_sync();
    }
    if changed {
        emit_current_overlay_kind(app);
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
        // 进入前先核验真实 WS_EX_TOPMOST，避免缓存卡在 CardPeek 时挡住补发置顶
        let _ = reconcile_overlay_kind_with_win32(app);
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
        if should_exit && !is_auto_hide_suspended() {
            // 用户已点击其他应用或空白桌面，退出时绝不抢夺焦点回旧窗口
            let _ = set_desktop_overlay_kind(app, DesktopOverlayKind::None, false);
        }
    }
}

/// 切换桌面态顶层覆盖模式并返回最新状态（切换前先与真实 Win32 置顶态对齐自愈）
pub fn toggle_desktop_overlay_mode(app: &AppHandle) -> Result<bool, String> {
    let current = reconcile_overlay_kind_with_win32(app);
    let next = !current.is_active();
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_overlay_exit_guard_single_source() {
        assert!(!should_exit_overlay_on_foreground(true, false, false));
        assert!(!should_exit_overlay_on_foreground(false, true, false));
        assert!(!should_exit_overlay_on_foreground(false, false, true));
        assert!(should_exit_overlay_on_foreground(false, false, false));
    }

    #[test]
    fn overlay_transition_grace_window_prevents_race() {
        assert!(!is_overlay_transition_in_flight(1000, 0));
        assert!(is_overlay_transition_in_flight(1500, 1000));
        assert!(!is_overlay_transition_in_flight(1800, 1000));
        assert!(!is_overlay_transition_in_flight(2500, 1000));
    }

    #[test]
    fn reapplies_active_overlay_only_when_topmost_drifted_after_grace() {
        assert!(should_reapply_active_overlay(
            DesktopOverlayKind::CardPeek,
            DesktopOverlayKind::CardPeek,
            false,
            false,
        ));
        assert!(!should_reapply_active_overlay(
            DesktopOverlayKind::CardPeek,
            DesktopOverlayKind::CardPeek,
            true,
            false,
        ));
        assert!(!should_reapply_active_overlay(
            DesktopOverlayKind::CardPeek,
            DesktopOverlayKind::CardPeek,
            false,
            true,
        ));
        assert!(!should_reapply_active_overlay(
            DesktopOverlayKind::None,
            DesktopOverlayKind::None,
            false,
            false,
        ));
    }

    #[test]
    fn auto_hide_guard_supports_nesting_and_ttl_self_healing() {
        AUTO_HIDE_SUSPEND_COUNT.store(0, Ordering::Release);
        AUTO_HIDE_SUSPEND_DEADLINE_MS.store(0, Ordering::Release);
        assert!(!is_auto_hide_suspended());

        {
            let _g1 = suspend_auto_hide();
            assert!(is_auto_hide_suspended());
            {
                let _g2 = suspend_auto_hide();
                assert!(is_auto_hide_suspended());
            }
            assert!(is_auto_hide_suspended());
        }
        assert!(!is_auto_hide_suspended());

        // 模拟外部系统弹窗挂死超出 TTL：自动自愈归零不锁死自动收起
        let _leaked = suspend_auto_hide();
        let past_deadline = AUTO_HIDE_SUSPEND_DEADLINE_MS
            .load(Ordering::Acquire)
            .saturating_add(1);
        assert!(!is_auto_hide_suspended_at(past_deadline));
        assert_eq!(AUTO_HIDE_SUSPEND_COUNT.load(Ordering::Acquire), 0);
        drop(_leaked);
    }
}
