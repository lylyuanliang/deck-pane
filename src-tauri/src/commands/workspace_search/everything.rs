//! Everything 1.4 的本地 Unicode IPC。每次查询独占一个消息窗口，不需 SDK DLL。
use super::Entry;
use std::cell::Cell;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};
use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::DataExchange::COPYDATASTRUCT;
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, FindWindowW, MsgWaitForMultipleObjectsEx, PeekMessageW,
    SendMessageTimeoutW, HWND_MESSAGE, MSG, MWMO_INPUTAVAILABLE, PM_NOREMOVE, QS_SENDMESSAGE,
    SMTO_ABORTIFHUNG, WINDOW_EX_STYLE, WINDOW_STYLE, WM_COPYDATA,
};

const MAX_RESULTS: u32 = 30;
const TIMEOUT: Duration = Duration::from_millis(2200);
const QUERY_W: usize = 2;
const MATCH_PATH: u32 = 4;
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

fn server() -> Option<HWND> {
    // SAFETY: 静态的窗口类名以零结尾，只查询已有窗口，不持有所有权。
    unsafe { FindWindowW(w!("EVERYTHING_TASKBAR_NOTIFICATION"), PCWSTR::null()).ok() }
}

pub(super) fn available() -> bool {
    server().is_some()
}

fn word(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        bytes.get(offset..offset + 4)?.try_into().ok()?,
    ))
}

fn string(bytes: &[u8], offset: usize) -> Option<String> {
    let mut units = Vec::new();
    let (pairs, _) = bytes.get(offset..)?.as_chunks::<2>();
    for pair in pairs.iter().take(32768) {
        let unit = u16::from_le_bytes(*pair);
        if unit == 0 {
            return String::from_utf16(&units).ok();
        }
        units.push(unit);
    }
    None
}

// LIST 头为七个 DWORD；每项三个 DWORD，字符串偏移相对于整个响应起点。
fn decode(bytes: &[u8]) -> Option<Vec<Entry>> {
    let count = word(bytes, 20)?;
    if count > MAX_RESULTS || bytes.len() < 28 + count as usize * 12 {
        return None;
    }
    let mut out = Vec::with_capacity(count as usize);
    for i in 0..count as usize {
        let offset = 28 + i * 12;
        let flags = word(bytes, offset)?;
        let name = string(bytes, word(bytes, offset + 4)? as usize)?;
        let parent = string(bytes, word(bytes, offset + 8)? as usize)?;
        if parent.is_empty() || name.is_empty() || name.contains(['\\', '/']) {
            continue;
        }
        out.push(Entry {
            path: format!("{}\\{}", parent.trim_end_matches('\\'), name),
            folder: flags & 1 == 1,
        });
    }
    Some(out)
}

struct Receiver(HWND, usize);
impl Drop for Receiver {
    fn drop(&mut self) {
        // SAFETY: 仅创建它的阻塞工作线程在返回前析构一次，先撤销回调，再销毁私有窗口。
        unsafe {
            let _ = RemoveWindowSubclass(self.0, Some(receive), self.1);
            let _ = DestroyWindow(self.0);
        }
    }
}

// SAFETY: 仅用于本线程私有窗口的子类过程，引用的 Cell 在撤销子类前始终存活。
unsafe extern "system" fn receive(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    if msg == WM_COPYDATA && lp.0 != 0 && data != 0 {
        // SAFETY: 系统在 WM_COPYDATA 处理期间保证结构及所指缓冲区有效；
        // 限长校验后立即复制，不保留消息指针。Cell 允许同步重入。
        unsafe {
            let packet = &*(lp.0 as *const COPYDATASTRUCT);
            if packet.dwData == id
                && !packet.lpData.is_null()
                && (28..=2_097_152).contains(&packet.cbData)
            {
                let bytes =
                    std::slice::from_raw_parts(packet.lpData.cast::<u8>(), packet.cbData as usize);
                let result = &*(data as *const Cell<Option<Vec<u8>>>);
                result.set(Some(bytes.to_vec()));
                return LRESULT(1);
            }
        }
        return LRESULT(0);
    }
    // SAFETY: 未处理的消息原样转发，在系统调用子类过程期间句柄仍有效。
    unsafe { DefSubclassProc(hwnd, msg, wp, lp) }
}

pub(super) fn query(text: &str) -> Result<Vec<Entry>, String> {
    let target = server().ok_or("Everything 未运行")?;
    let deadline = Instant::now() + TIMEOUT;
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let reply = Cell::new(None::<Vec<u8>>);
    // SAFETY: 使用系统 STATIC 类创建线程私有消息窗口，无父窗口资源需要释放。
    // reply 先于 Receiver 创建、后于它销毁；同步发送完成前请求数据始终存活。
    unsafe {
        let window = Receiver(
            CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("STATIC"),
                PCWSTR::null(),
                WINDOW_STYLE::default(),
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                None,
                None,
                None,
            )
            .map_err(|_| "无法建立 Everything 查询窗口")?,
            id as usize,
        );
        if !SetWindowSubclass(
            window.0,
            Some(receive),
            window.1,
            std::ptr::addr_of!(reply) as usize,
        )
        .as_bool()
        {
            return Err("无法接收 Everything 结果".into());
        }
        let mut bytes = Vec::new();
        // 普通文件名查询无需遍历每一项的父目录，仅在用户输入路径时开启路径匹配。
        let flags = if text.contains(['\\', '/']) {
            MATCH_PATH
        } else {
            0
        };
        let receiver = window.0;
        for value in [receiver.0 as usize as u32, id, flags, 0, MAX_RESULTS] {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        for unit in text.replace('/', "\\").encode_utf16().chain([0]) {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        let request = COPYDATASTRUCT {
            dwData: QUERY_W,
            cbData: bytes.len() as u32,
            lpData: bytes.as_mut_ptr().cast(),
        };
        let mut accepted = 0;
        let sent = SendMessageTimeoutW(
            target,
            WM_COPYDATA,
            WPARAM(receiver.0 as usize),
            LPARAM(std::ptr::addr_of!(request) as isize),
            SMTO_ABORTIFHUNG,
            500,
            Some(&mut accepted),
        );
        if sent.0 == 0 || accepted == 0 {
            return Err("Everything 未接受查询，请检查运行状态".into());
        }
        // PeekMessage 会派发跨线程同步消息；等待期间不轮询、不消费线程池其他消息。
        let mut msg = MSG::default();
        loop {
            let _ = PeekMessageW(&mut msg, window.0, WM_COPYDATA, WM_COPYDATA, PM_NOREMOVE);
            if let Some(bytes) = reply.take() {
                return decode(&bytes).ok_or_else(|| "Everything 返回的数据无效".into());
            }
            let remaining = deadline
                .saturating_duration_since(Instant::now())
                .as_millis() as u32;
            if remaining == 0 {
                return Err("Everything 查询超时".into());
            }
            let _ =
                MsgWaitForMultipleObjectsEx(None, remaining, QS_SENDMESSAGE, MWMO_INPUTAVAILABLE);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_incomplete_result() {
        let mut bytes = vec![0; 40];
        assert!(decode(&bytes).unwrap().is_empty());
        bytes[20] = 1;
        bytes[32] = 90;
        assert!(decode(&bytes).is_none());
        bytes[20] = 31;
        assert!(decode(&bytes).is_none());
    }

    #[test]
    fn local_everything_smoke() {
        if std::env::var_os("DECK_PANE_TEST_EVERYTHING").is_none() {
            return;
        }
        assert!(available());
        let results = query(r"\Windows\System32\notepad.exe").unwrap();
        assert!(results.iter().any(|item| !item.folder
            && item
                .path
                .to_lowercase()
                .ends_with(r"\windows\system32\notepad.exe")));
    }
}
