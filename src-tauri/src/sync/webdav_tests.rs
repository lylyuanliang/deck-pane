// WebDAV 客户端本地 Mock HTTP 单元测试
use super::*;
use std::sync::Arc;
use std::sync::Mutex;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::net::TcpStream;

#[derive(Clone)]
struct Req {
    method: String,
    path: String,
    authorization: Option<String>,
    content_type: Option<String>,
    if_match: Option<String>,
    body: Vec<u8>,
}

fn resp_with_headers(status: u16, headers: &[(&str, &str)], body: impl Into<Vec<u8>>) -> Vec<u8> {
    let payload = body.into();
    let mut head = format!(
        "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\n",
        payload.len()
    );
    for (k, v) in headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("Connection: close\r\n\r\n");
    [head.into_bytes(), payload].concat()
}

fn resp(status: u16, etag: Option<&str>, body: impl Into<Vec<u8>>) -> Vec<u8> {
    match etag {
        Some(tag) => resp_with_headers(status, &[("ETag", tag)], body),
        None => resp_with_headers(status, &[], body),
    }
}

fn run(fut: impl std::future::Future<Output = ()>) {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("创建测试运行时失败")
        .block_on(fut);
}

async fn read_req(sock: &mut TcpStream) -> Option<Req> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let end = loop {
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p + 4;
        }
    };
    let hdr = String::from_utf8_lossy(&buf[..end]);
    let mut lines = hdr.split("\r\n");
    let mut start = lines.next().unwrap_or("").split_whitespace();
    let method = start.next().unwrap_or("").to_string();
    let path = start.next().unwrap_or("").to_string();
    let mut authorization = None;
    let mut content_type = None;
    let mut if_match = None;
    let mut len = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            match key.as_str() {
                "content-length" => {
                    len = val.parse().unwrap_or(0);
                }
                "authorization" => {
                    authorization = Some(val);
                }
                "content-type" => {
                    content_type = Some(val);
                }
                "if-match" => {
                    if_match = Some(val);
                }
                _ => {}
            }
        }
    }
    let mut body = buf[end..].to_vec();
    while body.len() < len {
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(len);
    Some(Req {
        method,
        path,
        authorization,
        content_type,
        if_match,
        body,
    })
}

async fn mock<F>(f: F) -> (String, Arc<Mutex<Vec<Req>>>)
where
    F: Fn(&Req, usize) -> Vec<u8> + Send + Sync + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("绑定失败");
    let addr = listener.local_addr().expect("读取地址失败");
    let log = Arc::new(Mutex::new(Vec::new()));
    let log_bg = Arc::clone(&log);
    let handler = Arc::new(f);
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let rec = Arc::clone(&log_bg);
            let h = Arc::clone(&handler);
            tokio::spawn(async move {
                let Some(req) = read_req(&mut sock).await else {
                    return;
                };
                let idx = {
                    let mut guard = rec.lock().expect("锁失败");
                    let i = guard.len();
                    guard.push(req.clone());
                    i
                };
                let _ = sock.write_all(&h(&req, idx)).await;
            });
        }
    });
    (format!("http://{addr}"), log)
}

#[test]
fn ensure_dir_tree_and_connection_work() {
    run(async {
        let (url, log) = mock(|r, i| {
            let st = if r.method == "MKCOL" {
                if i % 2 == 0 {
                    201
                } else {
                    405
                }
            } else {
                404
            };
            resp(st, None, b"")
        })
        .await;
        let endpoint_with_prefix = format!("{url}/dav");
        let c = WebDavClient::new(&endpoint_with_prefix, "/deck-pane-sync/v1", "a", "p")
            .expect("带前缀 endpoint 应可构建");
        c.test_connection().await.expect("连通探测应成功");
        let paths: Vec<String> = log
            .lock()
            .expect("锁失败")
            .iter()
            .filter(|r| r.method == "MKCOL")
            .map(|r| r.path.clone())
            .collect();
        // 不应对 endpoint 自身前缀 /dav/ 发起 MKCOL
        assert!(!paths.iter().any(|p| p == "/dav/"));
        assert!(paths.iter().any(|p| p == "/dav/deck-pane-sync/"));
        assert!(paths.iter().any(|p| p == "/dav/deck-pane-sync/v1/"));
        for sub in SYNC_SUBDIRS {
            let expected = format!("/dav/deck-pane-sync/v1/{sub}/");
            assert!(paths.iter().any(|p| p == &expected), "缺少目录 {expected}");
        }
        // 所有请求均应携带正确 Basic Authorization 头（"a:p" -> "YTpw"）
        assert!(log
            .lock()
            .expect("锁失败")
            .iter()
            .all(|r| r.authorization.as_deref() == Some("Basic YTpw")));

        let (deny, _) = mock(|_, _| resp(401, None, b"denied")).await;
        let dc = WebDavClient::new(&deny, "/dav", "a", "p").expect("构建失败");
        assert!(matches!(
            dc.test_connection().await,
            Err(WebDavError::Unauthorized(_))
        ));
    });
}

#[test]
fn get_put_delete_protocol_and_redirect_behavior() {
    run(async {
        let (url, log) = mock(|r, _| match r.method.as_str() {
            "GET" if r.path.ends_with("/manifest.json") => resp(200, Some("\"e1\""), b"{}"),
            "GET" if r.path.ends_with("/redir") => {
                resp_with_headers(302, &[("Location", "/secret-target")], b"moved")
            }
            "PUT" if r.if_match.as_deref() == Some("\"e1\"") => resp(201, Some("\"e2\""), b""),
            "PUT" => resp(412, None, b"conflict"),
            _ => resp(404, None, b""),
        })
        .await;
        let c = WebDavClient::new(&url, "/dav/v1", "a", "p").expect("构建失败");
        assert_eq!(
            c.get_bytes("manifest.json").await.expect("GET 应成功"),
            Some((b"{}".to_vec(), Some("\"e1\"".into())))
        );
        assert_eq!(c.get_bytes("miss").await.expect("404 应返回 None"), None);
        // 302 不得自动跟随，防止 Authorization 头泄漏到目标地址
        let redir_err = c.get_bytes("redir").await.expect_err("302 应直接返回错误");
        assert!(matches!(redir_err, WebDavError::Http { status: 302, .. }));

        assert_eq!(
            c.put_bytes("m", b"ok", "application/json", Some("\"e1\""))
                .await
                .expect("PUT 应成功"),
            Some("\"e2\"".into())
        );
        assert!(matches!(
            c.put_bytes("m", b"ok", "application/json", Some("\"old\""))
                .await,
            Err(WebDavError::PreconditionFailed(_))
        ));
        c.delete("notes/a.json").await.expect("404 DELETE 应幂等");

        let recorded = log.lock().expect("锁失败");
        assert!(!recorded.iter().any(|r| r.path.contains("secret-target")));
        let put = recorded
            .iter()
            .find(|r| r.method == "PUT")
            .expect("应记录 PUT 请求");
        assert_eq!(put.body, b"ok");
        assert_eq!(put.content_type.as_deref(), Some("application/json"));
        assert_eq!(put.authorization.as_deref(), Some("Basic YTpw"));
        let del = recorded
            .iter()
            .find(|r| r.method == "DELETE")
            .expect("应记录 DELETE 请求");
        assert_eq!(del.path, "/dav/v1/notes/a.json");
    });
}

#[test]
fn errors_sanitized_and_transient_retry_works() {
    run(async {
        let pw = "fake-unit-test-pw-99";
        let basic = "Basic ZmFrZTp1bml0LXRlc3QtcHc=";
        let (url, log) = mock(move |r, idx| {
            let m = format!("pw={pw} Authorization: {basic} https://u:{pw}@dav.test/");
            if r.path.ends_with("/e401") {
                resp(401, None, m)
            } else if r.path.ends_with("/e429") {
                resp(429, None, m)
            } else if r.path.ends_with("/recover") && idx == 0 {
                resp(503, None, b"busy")
            } else if r.path.ends_with("/recover") {
                resp(200, None, b"ok")
            } else {
                resp(500, None, m)
            }
        })
        .await;
        let c = WebDavClient::new(&url, "/dav/v1", "a", pw).expect("构建失败");
        assert_eq!(
            c.get_bytes("recover")
                .await
                .expect("503 后重试应成功")
                .expect("应有响应体")
                .0,
            b"ok"
        );
        let e401 = c.get_bytes("e401").await.expect_err("应返回 401");
        let e429 = c.get_bytes("e429").await.expect_err("应返回 429");
        let e500 = c.get_bytes("e500").await.expect_err("应返回 500");
        assert!(matches!(e401, WebDavError::Unauthorized(_)));
        assert!(matches!(e429, WebDavError::RateLimited(_)));
        assert!(matches!(e500, WebDavError::Http { status: 500, .. }));
        for e in [&e401, &e429, &e500] {
            let t = e.to_string();
            assert!(!t.contains(pw) && !t.contains("ZmFrZTp1bml0LXRlc3QtcHc="));
            assert!(!t.contains("u:") && t.contains(REDACTED));
        }
        assert_eq!(
            log.lock()
                .expect("锁失败")
                .iter()
                .filter(|r| r.path.ends_with("/e429"))
                .count(),
            3
        );
        assert!(!format!("{c:?}").contains(pw));
    });
}

#[test]
fn sanitize_handles_tab_and_mixed_whitespace() {
    let tab_basic = sanitize_error_message("err Basic\tZmFrZTp0b2tlbg== end", "");
    assert!(!tab_basic.contains("ZmFrZTp0b2tlbg=="));
    assert!(tab_basic.contains(REDACTED));

    let tab_auth = sanitize_error_message("Authorization:\tBasic\tZmFrZTp0b2tlbg== rest", "");
    assert!(!tab_auth.contains("ZmFrZTp0b2tlbg=="));
    assert!(tab_auth.contains(REDACTED));

    let bearer = sanitize_error_message("Authorization:\tBearer\tsecret-tok-abc;", "");
    assert!(!bearer.contains("secret-tok-abc"));
    assert!(bearer.contains(REDACTED));

    // 普通英文单词不受误伤
    let plain = sanitize_error_message("basically fine", "");
    assert_eq!(plain, "basically fine");
}

#[test]
fn validation_and_insecure_http_checks() {
    assert!(WebDavClient::new("ftp://example.com", "/dav", "u", "p").is_err());
    assert!(WebDavClient::new("https://u:p@example.com/dav", "/v1", "u", "p").is_err());
    assert!(WebDavClient::new("https://example.com", "/dav/../evil", "u", "p").is_err());
    assert!(WebDavClient::new("https://example.com", r"/dav\evil", "u", "p").is_err());
    assert!(WebDavClient::new("https://example.com", "/dav/%2e%2e/evil", "u", "p").is_err());
    assert!(WebDavClient::new("https://example.com", "/dav/a%5cb", "u", "p").is_err());
    assert!(WebDavClient::new("https://example.com", "/dav/a%2fb", "u", "p").is_err());
    assert!(WebDavClient::new("https://example.com", "/dav/a%00b", "u", "p").is_err());
    run(async {
        let c = WebDavClient::new("https://example.com", "/dav", "u", "p").expect("构建失败");
        for bad in [
            "../x", r"a\b", "%2e%2e/x", "%2E%2E/x", "a%2fb", "a%5cb", "a%00b",
        ] {
            assert!(
                matches!(c.get_bytes(bad).await, Err(WebDavError::InvalidConfig(_))),
                "GET 应拒绝 {bad}"
            );
            assert!(
                matches!(
                    c.put_bytes(bad, b"x", "text/plain", None).await,
                    Err(WebDavError::InvalidConfig(_))
                ),
                "PUT 应拒绝 {bad}"
            );
            assert!(
                matches!(c.delete(bad).await, Err(WebDavError::InvalidConfig(_))),
                "DELETE 应拒绝 {bad}"
            );
        }
    });
    assert!(is_insecure_remote_http("http://dav.example.com/dav"));
    assert!(is_insecure_remote_http("http://172.15.0.1/dav"));
    assert!(is_insecure_remote_http("http://172.32.0.1/dav"));
    for safe in [
        "http://localhost:8080/dav",
        "http://127.0.0.1:8080/dav",
        "http://[::1]:8080/dav",
        "http://10.0.0.5/dav",
        "http://172.16.0.1/dav",
        "http://172.31.255.254/dav",
        "http://192.168.1.10/dav",
        "https://dav.example.com/dav",
    ] {
        assert!(!is_insecure_remote_http(safe));
    }
}
