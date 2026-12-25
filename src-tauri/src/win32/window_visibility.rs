// Win32 窗口任务栏与任务切换器（Alt+Tab / 任务视图）隐藏公共模块

/// 为指定窗口移除 WS_EX_APPWINDOW、补齐 WS_EX_TOOLWINDOW，并同步调用 ITaskbarList::DeleteTab
/// 确保窗口在任务栏、Alt+Tab 及 Shell 重启后均保持隐藏（不添加 WS_EX_NOACTIVATE，避免输入框与点击失效）
#[cfg(windows)]
pub fn hide_from_taskbar_and_switchers(hwnd_raw: isize) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{ITaskbarList, TaskbarList};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
    };

    if hwnd_raw == 0 {
        return false;
    }

    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
    let style_ok = {
        // SAFETY: hwnd 来自调用方持有的有效顶层 WebView/原生窗口句柄，仅读写其标准扩展样式位并触发框架刷新
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let next = (style & !(WS_EX_APPWINDOW.0 as isize)) | (WS_EX_TOOLWINDOW.0 as isize);
            let set_res = SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
            let _ = SetWindowPos(
                hwnd,
                HWND::default(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
            set_res != 0 || GetWindowLongPtrW(hwnd, GWL_EXSTYLE) == next
        }
    };

    // 同步通过 ITaskbarList::DeleteTab 通知外壳移除该窗口的任务栏/切换器项（失败不影响已设置的扩展样式）
    // SAFETY: 仅在 CoInitializeEx 返回 S_OK/S_FALSE 时于作用域结束时配对调用 CoUninitialize，避免破坏调用线程既有 COM 模式
    unsafe {
        let init_hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let should_uninit = init_hr.0 == 0 || init_hr.0 == 1;
        if let Ok(taskbar) =
            CoCreateInstance::<_, ITaskbarList>(&TaskbarList, None, CLSCTX_INPROC_SERVER)
        {
            if taskbar.HrInit().is_ok() {
                let _ = taskbar.DeleteTab(hwnd);
            }
        }
        if should_uninit {
            CoUninitialize();
        }
    }

    style_ok
}

/// 非 Windows 平台占位实现
#[cfg(not(windows))]
pub fn hide_from_taskbar_and_switchers(_hwnd_raw: isize) -> bool {
    false
}

/// 计算移除 WS_EX_APPWINDOW 并添加 WS_EX_TOOLWINDOW 后的目标扩展样式位
pub fn compute_hidden_switcher_ex_style(
    style: isize,
    app_window: isize,
    tool_window: isize,
) -> isize {
    (style & !app_window) | tool_window
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_toolwindow_style_without_appwindow() {
        const APP: isize = 0x0004_0000;
        const TOOL: isize = 0x0000_0080;
        const LAYERED: isize = 0x0008_0000;
        let next = compute_hidden_switcher_ex_style(APP | LAYERED, APP, TOOL);
        assert_eq!(next & APP, 0);
        assert_ne!(next & TOOL, 0);
        assert_ne!(next & LAYERED, 0);
    }
}
