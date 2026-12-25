// 桌面态顶层覆盖模式类型与当前桌面可见普通应用窗口探测模块

/// 桌面画布顶层覆盖模式
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[repr(u8)]
pub enum DesktopOverlayKind {
    /// 常规桌面层：紧贴壁纸/图标之上、普通应用之下
    #[default]
    None = 0,
    /// 手动唤起覆盖态（快捷键 / 边缘热区 / 托盘）：全屏半透明幕布，拦截背景点击
    Manual = 1,
    /// 点击背后暴露卡片触发的轻量置顶预览态：无遮挡幕布，非工具区保持穿透且点击即还原
    CardPeek = 2,
}

impl DesktopOverlayKind {
    /// 从原子整数无损还原覆盖模式
    pub fn from_u8(raw: u8) -> Self {
        match raw {
            1 => Self::Manual,
            2 => Self::CardPeek,
            _ => Self::None,
        }
    }

    /// 转换为原子存储编码
    pub fn as_u8(self) -> u8 {
        self as u8
    }

    /// 是否处于任一置顶覆盖态
    pub fn is_active(self) -> bool {
        !matches!(self, Self::None)
    }

    /// 前端事件序列化名称
    pub fn as_event_name(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Manual => "manual",
            Self::CardPeek => "cardPeek",
        }
    }
}

/// 探测当前虚拟桌面是否存在至少一个可见的普通外部应用窗口（用于避免纯空桌面点击卡片时无意义置顶）
#[cfg(windows)]
pub fn has_visible_app_window(own_desktop_hwnd: isize) -> bool {
    use crate::win32::foreground_hook::is_hwnd_desktop_surface;
    use core::ffi::c_void;
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetLayeredWindowAttributes, GetWindowLongPtrW, GetWindowRect,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible, GWL_EXSTYLE,
        LAYERED_WINDOW_ATTRIBUTES_FLAGS, LWA_ALPHA, WS_EX_LAYERED, WS_EX_TOOLWINDOW,
        WS_EX_TRANSPARENT,
    };

    struct Probe {
        own_desktop_hwnd: isize,
        own_pid: u32,
        found: bool,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        // SAFETY: lparam 仅指向本函数栈上有效的 Probe 结构体，EnumWindows 同步执行完毕前不会失效
        let probe = &mut *(lparam.0 as *mut Probe);
        if hwnd.0 as isize == probe.own_desktop_hwnd {
            return BOOL(1);
        }
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return BOOL(1);
        }
        let mut pid: u32 = 0;
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 || pid == probe.own_pid {
            return BOOL(1);
        }
        if is_hwnd_desktop_surface(hwnd, probe.own_desktop_hwnd) {
            return BOOL(1);
        }
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        if (ex_style & (WS_EX_TOOLWINDOW.0 | WS_EX_TRANSPARENT.0)) != 0 {
            return BOOL(1);
        }
        if (ex_style & WS_EX_LAYERED.0) != 0 {
            let mut alpha: u8 = 255;
            let mut flags = LAYERED_WINDOW_ATTRIBUTES_FLAGS(0);
            if GetLayeredWindowAttributes(hwnd, None, Some(&mut alpha), Some(&mut flags)).is_ok()
                && (flags.0 & LWA_ALPHA.0) != 0
                && alpha == 0
            {
                return BOOL(1);
            }
        }
        let mut cloaked: u32 = 0;
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut c_void,
            core::mem::size_of::<u32>() as u32,
        )
        .is_ok()
            && cloaked != 0
        {
            return BOOL(1);
        }
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err()
            || rect.right - rect.left < 40
            || rect.bottom - rect.top < 40
        {
            return BOOL(1);
        }
        probe.found = true;
        BOOL(0)
    }

    // SAFETY: 仅枚举顶层窗口属性做只读判定，Probe 生存期覆盖整个同步 EnumWindows 调用
    let mut probe = Probe {
        own_desktop_hwnd,
        own_pid: unsafe { GetCurrentProcessId() },
        found: false,
    };
    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM(&mut probe as *mut Probe as isize));
    }
    probe.found
}

/// 非 Windows 平台占位实现
#[cfg(not(windows))]
pub fn has_visible_app_window(_own_desktop_hwnd: isize) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_kind_roundtrips_and_reports_active() {
        assert_eq!(DesktopOverlayKind::from_u8(0), DesktopOverlayKind::None);
        assert_eq!(DesktopOverlayKind::from_u8(1), DesktopOverlayKind::Manual);
        assert_eq!(DesktopOverlayKind::from_u8(2), DesktopOverlayKind::CardPeek);
        assert_eq!(DesktopOverlayKind::from_u8(99), DesktopOverlayKind::None);

        assert!(!DesktopOverlayKind::None.is_active());
        assert!(DesktopOverlayKind::Manual.is_active());
        assert!(DesktopOverlayKind::CardPeek.is_active());
        assert_eq!(DesktopOverlayKind::CardPeek.as_event_name(), "cardPeek");
    }
}
