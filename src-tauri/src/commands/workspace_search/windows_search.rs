//! 通过系统 OLE DB 提供程序读取本机 Windows Search 索引，不启动外部进程。
use std::{
    mem::{offset_of, size_of, ManuallyDrop},
    ptr::{self, null_mut},
};
use windows::{
    core::{w, Interface, Result as WinResult, GUID, HSTRING, VARIANT},
    Win32::{
        Foundation::E_FAIL,
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
                COINIT_MULTITHREADED,
            },
            Search::{
                IAccessor, ICommandProperties, ICommandText, IDBCreateCommand, IDBCreateSession,
                IDBInitialize, IDataInitialize, IRowset, DBACCESSOR_ROWDATA, DBBINDING,
                DBPART_STATUS, DBPART_VALUE, DBPROP, DBPROPOPTIONS_OPTIONAL, DBPROPSET,
                DBPROP_COMMANDTIMEOUT, DBSTATUS_S_OK, DBTYPE_UI4, DBTYPE_WSTR, HACCESSOR,
                MSDAINITIALIZE,
            },
        },
    },
};

use super::Entry;

// GUID 取自 Windows SDK oledb.h。
const DIALECT: GUID = GUID::from_u128(0xc8b521fb_5cf3_11ce_ade5_00aa0044773d);
const ROW_PROPERTIES: GUID = GUID::from_u128(0xc8b522be_5cf3_11ce_ade5_00aa0044773d);
const LIMIT: usize = 30;
const PATH_CHARS: usize = 4096;

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: 仅初始化成功后创建守卫，所有接口已在同一线程释放。
        unsafe { CoUninitialize() }
    }
}

struct Binding(IAccessor, HACCESSOR);
impl Drop for Binding {
    fn drop(&mut self) {
        // SAFETY: 句柄由同一个访问器成功创建，仅在此释放一次。
        unsafe {
            let _ = self.0.ReleaseAccessor(self.1, None);
        }
    }
}

#[repr(C)]
struct Row {
    path_status: u32,
    attrs_status: u32,
    attrs: u32,
    path: [u16; PATH_CHARS],
}

fn bind(rows: &IRowset) -> WinResult<Binding> {
    let access: IAccessor = rows.cast()?;
    let mut handle = HACCESSOR::default();
    let parts = (DBPART_STATUS.0 | DBPART_VALUE.0) as u32;
    let columns = [
        DBBINDING {
            iOrdinal: 1,
            dwPart: parts,
            obValue: offset_of!(Row, path),
            obStatus: offset_of!(Row, path_status),
            wType: DBTYPE_WSTR.0 as u16,
            cbMaxLen: size_of::<[u16; PATH_CHARS]>(),
            ..Default::default()
        },
        DBBINDING {
            iOrdinal: 2,
            dwPart: parts,
            obValue: offset_of!(Row, attrs),
            obStatus: offset_of!(Row, attrs_status),
            wType: DBTYPE_UI4.0 as u16,
            cbMaxLen: size_of::<u32>(),
            ..Default::default()
        },
    ];
    let mut status = [0u32; 2];
    // SAFETY: 绑定数组和状态数组都含两个元素，偏移和长度来自实际的 repr(C) 接收结构。
    unsafe {
        access.CreateAccessor(
            DBACCESSOR_ROWDATA.0 as u32,
            columns.len(),
            columns.as_ptr(),
            size_of::<Row>(),
            &mut handle,
            Some(status.as_mut_ptr()),
        )?;
    }
    let binding = Binding(access, handle);
    if status != [0, 0] {
        return Err(E_FAIL.into());
    }
    Ok(binding)
}

fn collect_rows(rows: IRowset) -> WinResult<Vec<Entry>> {
    let binding = bind(&rows)?;
    let mut result = Vec::new();
    for _ in 0..LIMIT {
        let mut handle = 0usize;
        let mut count = 0;
        // SAFETY: 调用方提供一个可写行句柄，切片长度 1 使 OLE DB 每次只返回一行。
        unsafe {
            rows.GetNextRows(0, 0, &mut count, &mut [ptr::addr_of_mut!(handle)])?;
        }
        if count == 0 {
            break;
        }
        let mut row = Row {
            path_status: u32::MAX,
            attrs_status: u32::MAX,
            attrs: 0,
            path: [0; PATH_CHARS],
        };
        // SAFETY: 句柄来自本行集，Row 的字段和已绑定类型一致。先释放当前行再传播读取错误。
        unsafe {
            let read = rows.GetData(handle, binding.1, ptr::addr_of_mut!(row).cast());
            rows.ReleaseRows(1, &handle, ptr::null(), null_mut(), null_mut())?;
            read?;
        }
        if row.path_status != DBSTATUS_S_OK.0 as u32 || row.attrs_status != DBSTATUS_S_OK.0 as u32 {
            continue;
        }
        let Some(end) = row.path.iter().position(|&c| c == 0) else {
            continue;
        };
        let Ok(path) = String::from_utf16(&row.path[..end]) else {
            continue;
        };
        let bytes = path.as_bytes();
        if bytes.len() > 3 && bytes[0].is_ascii_alphabetic() && &bytes[1..3] == b":\\" {
            result.push(Entry {
                path,
                folder: row.attrs & 0x10 != 0,
            });
        }
    }
    Ok(result)
}

fn run(sql: &str) -> WinResult<Vec<Entry>> {
    // SAFETY: 在阻塞线程上初始化 COM，成功后用局部守卫确保同线程配对释放。
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
    }
    let _apartment = Apartment;
    let mut source = None;
    let mut result = None;
    // SAFETY: 仅实例化系统组件，接口标识与接收类型匹配，SQL 和所有输出指针在同步调用中保持有效。
    unsafe {
        let loader: IDataInitialize =
            CoCreateInstance(&MSDAINITIALIZE, None, CLSCTX_INPROC_SERVER)?;
        loader.GetDataSource(
            None,
            CLSCTX_INPROC_SERVER.0,
            w!("Provider=Search.CollatorDSO.1;Extended Properties='Application=Windows';"),
            &IDBInitialize::IID,
            &mut source,
        )?;
        let db: IDBInitialize = source.ok_or(E_FAIL)?.cast()?;
        db.Initialize()?;
        let sessions: IDBCreateSession = db.cast()?;
        let commands: IDBCreateCommand = sessions
            .CreateSession(None, &IDBCreateCommand::IID)?
            .cast()?;
        let command: ICommandText = commands.CreateCommand(None, &ICommandText::IID)?.cast()?;
        command.SetCommandText(&DIALECT, &HSTRING::from(sql))?;
        if let Ok(props) = command.cast::<ICommandProperties>() {
            // 整数 VARIANT 不拥有外部资源。驱动不支持可选超时属性时仍有外层超时。
            let mut timeout = DBPROP {
                dwPropertyID: DBPROP_COMMANDTIMEOUT.0 as u32,
                dwOptions: DBPROPOPTIONS_OPTIONAL.0 as u32,
                vValue: ManuallyDrop::new(VARIANT::from(2i32)),
                ..Default::default()
            };
            let _ = props.SetProperties(&[DBPROPSET {
                rgProperties: &mut timeout,
                cProperties: 1,
                guidPropertySet: ROW_PROPERTIES,
            }]);
        }
        command.Execute(None, &IRowset::IID, None, None, Some(&mut result))?;
        collect_rows(result.ok_or(E_FAIL)?.cast()?)
    }
}

fn condition(text: &str) -> String {
    let mut escaped = String::new();
    for ch in text.chars() {
        match ch {
            '\'' => escaped.push_str("''"),
            '[' | '%' | '_' => escaped.push_str(&format!("[{ch}]")),
            '/' => escaped.push('\\'),
            _ => escaped.push(ch),
        }
    }
    // 普通词优先用文件名列，避免每次输入都对完整路径做高成本字符串匹配。
    let field = if escaped.contains('\\') {
        "System.ItemPathDisplay"
    } else {
        "System.FileName"
    };
    format!(" AND {field} LIKE '%{escaped}%'")
}

pub(super) fn available() -> bool {
    // 使用本机文件名不可能出现的字符，仅验证连接、查询和列绑定。
    run("SELECT TOP 1 System.ItemPathDisplay, System.FileAttributes FROM SYSTEMINDEX WHERE System.FileName = '?:*'").is_ok()
}

pub(super) fn query(text: &str) -> Result<Vec<Entry>, String> {
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    if text.chars().count() > 256 || text.chars().any(char::is_control) {
        return Err("请输入有效的文件名或路径".into());
    }
    let mut sql = format!("SELECT TOP {LIMIT} System.ItemPathDisplay, System.FileAttributes FROM SYSTEMINDEX WHERE System.ItemUrl LIKE 'file:%'");
    for part in text.split_whitespace().take(16) {
        sql.push_str(&condition(part));
    }
    run(&sql).map_err(|_| "Windows Search 索引不可用".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_literal_and_like_tokens() {
        assert_eq!(
            condition("a'b_1%[x]"),
            " AND System.FileName LIKE '%a''b[_]1[%][[]x]%'"
        );
        assert_eq!(
            condition("甲/乙"),
            " AND System.ItemPathDisplay LIKE '%甲\\乙%'"
        );
        assert!(query("\0").is_err());
        assert!(query(" ").unwrap().is_empty());
    }

    #[test]
    fn windows_search_smoke() {
        if std::env::var("DECK_PANE_TEST_WINDOWS_SEARCH").as_deref() != Ok("1") {
            return;
        }
        assert!(available());
        let rows = query("ProgramData/Microsoft/Windows .lnk").unwrap();
        println!("Windows Search 系统快捷方式命中 {} 条", rows.len());
        assert!(!rows.is_empty() && rows.len() <= LIMIT);
    }
}
