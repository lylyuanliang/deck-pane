// Win32 虚拟桌面固定模块：通过 Shell 未公开 COM 接口 IVirtualDesktopPinnedApps 将桌面窗口固定到所有虚拟桌面
// 说明：仅在单窗口上调用 PinView，由 DWM 在每个虚拟桌面上绘制同一个 HWND，不会随桌面数量倍增进程或内存开销

/// 跨平台查询当前操作是否受支持
pub fn is_virtual_desktop_pinning_supported() -> bool {
    cfg!(windows)
}

#[cfg(windows)]
mod native {
    use core::ffi::c_void;
    use windows::core::{Interface, GUID, HRESULT};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, IServiceProvider, CLSCTX_LOCAL_SERVER,
        COINIT_APARTMENTTHREADED,
    };

    /// ImmersiveShell 服务宿主 CLSID（Win10/Win11 长期稳定）
    const CLSID_IMMERSIVE_SHELL: GUID = GUID::from_u128(0xC2F03A33_21F5_47FA_B4BB_156362A2F239);
    /// IApplicationViewCollection IID（Win10 1809+ 与 Win11 21H2~26H2 稳定）
    const IID_IAPPLICATION_VIEW_COLLECTION: GUID =
        GUID::from_u128(0x1841C6D7_4F9D_42C0_AF41_8747538F10E5);
    /// VirtualDesktopPinnedApps 服务 CLSID
    const CLSID_VIRTUAL_DESKTOP_PINNED_APPS: GUID =
        GUID::from_u128(0xB5A399E7_1C87_46B8_88E9_FC5747B171BD);
    /// IVirtualDesktopPinnedApps IID
    const IID_IVIRTUAL_DESKTOP_PINNED_APPS: GUID =
        GUID::from_u128(0x4CE81583_1E4C_4632_A621_07A53543148F);

    /// COM 初始化 RAII 守卫：仅在本线程由本函数初始化成功（S_OK / S_FALSE）时自动释放
    struct ComInitGuard {
        should_uninit: bool,
    }

    impl ComInitGuard {
        fn enter_sta() -> Self {
            // SAFETY: 在当前线程尝试以 STA 初始化 COM，通过返回 HRESULT 判定是否需要配对调用 CoUninitialize
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            let should_uninit = hr.0 == 0 || hr.0 == 1;
            Self { should_uninit }
        }
    }

    impl Drop for ComInitGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                // SAFETY: 与 enter_sta 中成功的 CoInitializeEx 严格一一配对
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    /// 极简 COM 接口指针 RAII 封装：析构时自动调用 IUnknown::Release（vtable 槽位 2）
    struct RawComPtr(*mut c_void);

    impl RawComPtr {
        fn as_ptr(&self) -> *mut c_void {
            self.0
        }

        /// 读取 COM vtable 指定槽位函数指针
        ///
        /// # Safety
        /// 调用方须确保 `self.0` 指向有效 COM 对象且 `index` 位于该接口真实 vtable 范围内
        unsafe fn vtbl_slot(&self, index: usize) -> *const c_void {
            let vtbl = *(self.0 as *const *const *const c_void);
            *vtbl.add(index)
        }
    }

    impl Drop for RawComPtr {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: self.0 为通过 QueryService / GetViewForHwnd 获取的有效 COM 接口引用，此处仅执行一次 Release
                unsafe {
                    let release: unsafe extern "system" fn(*mut c_void) -> u32 =
                        core::mem::transmute(self.vtbl_slot(2));
                    let _ = release(self.0);
                }
            }
        }
    }

    /// 将指定 HWND 固定或取消固定至全部虚拟桌面
    pub fn set_window_pinned_all_desktops(hwnd_raw: isize, pinned: bool) -> Result<(), String> {
        if hwnd_raw == 0 {
            return Err("无效的窗口句柄 0".to_string());
        }

        let _com_guard = ComInitGuard::enter_sta();
        let hwnd = HWND(hwnd_raw as *mut c_void);

        /// 通过 IServiceProvider vtable 槽位 3 执行原始 QueryService 调用（避免要求目标接口实现 windows-core Interface trait）
        ///
        /// # Safety
        /// 调用方须确保 `shell` 为当前线程有效的 `IServiceProvider` COM 接口指针，且 `service_id` / `iid` 指向合法 GUID
        unsafe fn query_service_raw(
            shell: &IServiceProvider,
            service_id: &GUID,
            iid: &GUID,
        ) -> Result<RawComPtr, String> {
            let shell_ptr = shell.as_raw();
            let vtbl = *(shell_ptr as *const *const *const c_void);
            let query_service: unsafe extern "system" fn(
                *mut c_void,
                *const GUID,
                *const GUID,
                *mut *mut c_void,
            ) -> HRESULT = core::mem::transmute(*vtbl.add(3));
            let mut out_ptr: *mut c_void = core::ptr::null_mut();
            let hr = query_service(shell_ptr, service_id, iid, &mut out_ptr);
            if hr.is_err() || out_ptr.is_null() {
                return Err(format!("QueryService 失败: {hr:?}"));
            }
            Ok(RawComPtr(out_ptr))
        }

        // SAFETY: 通过标准 ImmersiveShell IServiceProvider 查询未公开但长期稳定的 IApplicationViewCollection 与 IVirtualDesktopPinnedApps，
        // 所有返回的原始 COM 指针均立即交由 RawComPtr RAII 管理，确保提前返回时正确释放引用计数
        unsafe {
            let shell: IServiceProvider =
                CoCreateInstance(&CLSID_IMMERSIVE_SHELL, None, CLSCTX_LOCAL_SERVER)
                    .map_err(|e| format!("创建 ImmersiveShell 服务宿主失败: {e}"))?;

            let view_collection = query_service_raw(
                &shell,
                &IID_IAPPLICATION_VIEW_COLLECTION,
                &IID_IAPPLICATION_VIEW_COLLECTION,
            )
            .map_err(|e| format!("查询 IApplicationViewCollection 失败: {e}"))?;

            // IApplicationViewCollection 继承 IUnknown：0..2 为 IUnknown，3=GetViews，4=GetViewsByZOrder，5=GetViewsByAppUserModelId，6=GetViewForHwnd
            let get_view_for_hwnd: unsafe extern "system" fn(
                *mut c_void,
                HWND,
                *mut *mut c_void,
            ) -> HRESULT = core::mem::transmute(view_collection.vtbl_slot(6));
            let mut app_view_raw: *mut c_void = core::ptr::null_mut();
            let hr = get_view_for_hwnd(view_collection.as_ptr(), hwnd, &mut app_view_raw);
            if hr.is_err() || app_view_raw.is_null() {
                return Err(format!(
                    "GetViewForHwnd 失败（window 可能未注册到外壳视图）: {hr:?}"
                ));
            }
            let app_view = RawComPtr(app_view_raw);

            let pinned_apps = query_service_raw(
                &shell,
                &CLSID_VIRTUAL_DESKTOP_PINNED_APPS,
                &IID_IVIRTUAL_DESKTOP_PINNED_APPS,
            )
            .map_err(|e| format!("查询 IVirtualDesktopPinnedApps 失败: {e}"))?;

            // IVirtualDesktopPinnedApps 继承 IUnknown：
            // 3=IsAppIdPinned，4=PinAppID，5=UnpinAppID，6=IsViewPinned，7=PinView，8=UnpinView
            let is_view_pinned: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut i32,
            ) -> HRESULT = core::mem::transmute(pinned_apps.vtbl_slot(6));
            let mut currently_pinned: i32 = 0;
            let check_hr = is_view_pinned(
                pinned_apps.as_ptr(),
                app_view.as_ptr(),
                &mut currently_pinned,
            );
            if check_hr.is_err() {
                return Err(format!("IsViewPinned 调用失败: {check_hr:?}"));
            }

            let is_pinned = currently_pinned != 0;
            if is_pinned == pinned {
                return Ok(());
            }

            if pinned {
                let pin_view: unsafe extern "system" fn(*mut c_void, *mut c_void) -> HRESULT =
                    core::mem::transmute(pinned_apps.vtbl_slot(7));
                let pin_hr = pin_view(pinned_apps.as_ptr(), app_view.as_ptr());
                if pin_hr.is_err() {
                    return Err(format!("PinView 固定到全部虚拟桌面失败: {pin_hr:?}"));
                }
            } else {
                let unpin_view: unsafe extern "system" fn(*mut c_void, *mut c_void) -> HRESULT =
                    core::mem::transmute(pinned_apps.vtbl_slot(8));
                let unpin_hr = unpin_view(pinned_apps.as_ptr(), app_view.as_ptr());
                if unpin_hr.is_err() {
                    return Err(format!("UnpinView 取消固定失败: {unpin_hr:?}"));
                }
            }
        }

        Ok(())
    }
}

/// 将指定窗口固定或取消固定到所有虚拟桌面（非 Windows 或未知系统版本安全降级）
#[cfg(windows)]
pub fn set_window_pinned_all_desktops(hwnd_raw: isize, pinned: bool) -> Result<(), String> {
    native::set_window_pinned_all_desktops(hwnd_raw, pinned)
}

/// 非 Windows 平台虚拟桌面固定占位实现
#[cfg(not(windows))]
pub fn set_window_pinned_all_desktops(_hwnd_raw: isize, _pinned: bool) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_null_hwnd() {
        let res = set_window_pinned_all_desktops(0, true);
        #[cfg(windows)]
        assert!(res.is_err());
        #[cfg(not(windows))]
        assert!(res.is_ok());
    }
}
