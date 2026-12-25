// 胶囊窗口防夺焦：显示时不激活、不进 Alt+Tab、不占任务栏
#[cfg(windows)]
pub fn mark_clickable_overlay(hwnd: isize) -> bool {
    // 复用公共隐藏工具：去掉 APPWINDOW、补上 TOOLWINDOW 并移除任务栏项；
    // 不加 WS_EX_NOACTIVATE，避免胶囊列表点击与滚轮失效
    crate::win32::window_visibility::hide_from_taskbar_and_switchers(hwnd)
}

/// 不激活地显示窗口（SW_SHOWNOACTIVATE），避免弹出胶囊把焦点从当前应用抢走
#[cfg(windows)]
pub fn show_without_activate(hwnd: isize) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE};
    unsafe { ShowWindow(HWND(hwnd as *mut core::ffi::c_void), SW_SHOWNOACTIVATE).as_bool() }
}

#[cfg(not(windows))]
pub fn mark_clickable_overlay(_hwnd: isize) -> bool {
    false
}

#[cfg(not(windows))]
pub fn show_without_activate(_hwnd: isize) -> bool {
    false
}
