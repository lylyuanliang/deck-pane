// 轻量 WebDAV 客户端与强脱敏错误处理（仅依赖 MKCOL/HEAD/GET/PUT/DELETE 与 ETag/If-Match）
use reqwest::header::HeaderMap;
use reqwest::header::CONTENT_TYPE;
use reqwest::header::ETAG;
use reqwest::header::IF_MATCH;
use reqwest::redirect::Policy;
use reqwest::Client;
use reqwest::Method;
use reqwest::Response;
use reqwest::Url;
use std::fmt;
use std::net::IpAddr;
use std::time::Duration;

const REQUEST_TIMEOUT_SECS: u64 = 20;
const RETRY_BACKOFFS_MS: &[u64] = &[300, 900];
const MAX_ERROR_BODY_CHARS: usize = 512;
const SYNC_SUBDIRS: &[&str] = &["settings", "cards", "notes", "reminders", "clipboard"];
const REDACTED: &str = "<REDACTED>";

/// WebDAV 同步客户端错误类型
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebDavError {
    InvalidConfig(String),
    Unauthorized(String),
    PreconditionFailed(String),
    RateLimited(String),
    Network(String),
    Http { status: u16, message: String },
}

impl fmt::Display for WebDavError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfig(m)
            | Self::Unauthorized(m)
            | Self::PreconditionFailed(m)
            | Self::RateLimited(m)
            | Self::Network(m) => f.write_str(m),
            Self::Http { status, message } => write!(f, "HTTP {status}: {message}"),
        }
    }
}

impl std::error::Error for WebDavError {}

/// 对错误信息做脱敏处理，移除密码、Authorization/Basic 头与嵌入凭据 URL
pub fn sanitize_error_message(raw: &str, password: &str) -> String {
    let mut text = if password.is_empty() {
        raw.to_string()
    } else {
        raw.replace(password, REDACTED)
    };
    text = redact_url_credentials(&text);
    text = redact_prefixed_token(&text, "authorization:", false);
    redact_prefixed_token(&text, "basic", true)
}

fn redact_url_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(sep) = rest.find("://") {
        out.push_str(&rest[..sep + 3]);
        let tail = &rest[sep + 3..];
        let end = tail
            .find(|c: char| {
                c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\'' | ')' | ']')
            })
            .unwrap_or(tail.len());
        let auth = &tail[..end];
        if let Some(at) = auth.rfind('@') {
            out.push_str(REDACTED);
            out.push_str(&auth[at..]);
        } else {
            out.push_str(auth);
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

fn redact_prefixed_token(input: &str, needle: &str, require_boundary: bool) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    while let Some(rel) = lower[cursor..].find(needle) {
        let start = cursor + rel;
        let boundary_ok = !require_boundary
            || start == 0
            || !lower[..start]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_ascii_alphanumeric());
        let after_needle = start + needle.len();
        let req_idx = skip_spaces(&lower, after_needle);
        // 需要词边界的场景（如 Basic）必须紧跟至少一个水平空白字符，避免误伤普通单词
        let has_sep = !require_boundary || req_idx > after_needle;
        let end = if !require_boundary {
            let scheme_tok = ["basic", "bearer", "digest"].iter().find_map(|s| {
                if !lower[req_idx..].starts_with(s) {
                    return None;
                }
                let after_scheme = req_idx + s.len();
                let tok_start = skip_spaces(&lower, after_scheme);
                (tok_start > after_scheme).then_some(tok_start)
            });
            match scheme_tok {
                Some(p) => token_end(&lower, p),
                None => lower[req_idx..]
                    .find([';', ',', '\r', '\n'])
                    .map_or(input.len(), |o| req_idx + o),
            }
        } else {
            token_end(&lower, req_idx)
        };
        if boundary_ok && has_sep && end > req_idx {
            out.push_str(&input[cursor..start]);
            out.push_str(REDACTED);
            cursor = end;
        } else {
            out.push_str(&input[cursor..after_needle]);
            cursor = after_needle;
        }
    }
    out.push_str(&input[cursor..]);
    out
}

fn skip_spaces(s: &str, mut idx: usize) -> usize {
    let bytes = s.as_bytes();
    while idx < bytes.len() && matches!(bytes[idx], b' ' | b'\t') {
        idx += 1;
    }
    idx
}

fn token_end(s: &str, start: usize) -> usize {
    s[start..]
        .find(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '"' | '\'' | ')' | ']'))
        .map(|o| start + o)
        .unwrap_or(s.len())
}

/// 判断是否为面向远端非内网主机的明文 HTTP 地址
pub fn is_insecure_remote_http(endpoint_url: &str) -> bool {
    let Ok(url) = Url::parse(endpoint_url.trim()) else {
        return false;
    };
    if url.scheme() != "http" {
        return false;
    }
    let Some(host_val) = url.host() else {
        return true;
    };
    let host = host_val
        .to_string()
        .trim_matches(['[', ']'])
        .to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".localhost") {
        return false;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return !match ip {
            IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
            IpAddr::V6(v6) => {
                v6.is_loopback()
                    || v6
                        .to_ipv4_mapped()
                        .is_some_and(|v4| v4.is_loopback() || v4.is_private())
            }
        };
    }
    true
}

fn validate_path(path: &str, label: &str) -> Result<(), WebDavError> {
    let lower = path.to_ascii_lowercase();
    let has_forbidden = lower.contains("..")
        || lower.contains('\\')
        || lower.contains('\0')
        || lower.contains("%2e%2e")
        || lower.contains("%5c")
        || lower.contains("%2f")
        || lower.contains("%00");
    if has_forbidden {
        return Err(WebDavError::InvalidConfig(format!(
            "{label} 包含非法路径字符"
        )));
    }
    Ok(())
}

fn clean_segments(path: &str) -> Vec<String> {
    path.split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != ".")
        .map(ToOwned::to_owned)
        .collect()
}

fn extract_etag(headers: &HeaderMap) -> Option<String> {
    headers
        .get(ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn has_raw_creds(raw: &str) -> bool {
    let Some(after) = raw.find("://").map(|i| &raw[i + 3..]) else {
        return false;
    };
    after[..after.find(['/', '?', '#']).unwrap_or(after.len())].contains('@')
}

/// 轻量 WebDAV HTTP 客户端（Debug 实现绝不输出密码）
pub struct WebDavClient {
    client: Client,
    origin_url: Url,
    endpoint_segments: Vec<String>,
    base_segments: Vec<String>,
    username: String,
    password: String,
}

impl fmt::Debug for WebDavClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebDavClient")
            .field("origin", &self.origin_url.as_str())
            .field("base_path", &format!("/{}", self.base_segments.join("/")))
            .field("username", &self.username)
            .field("password", &REDACTED)
            .finish()
    }
}

impl WebDavClient {
    /// 校验端点地址与路径后构建 WebDAV 客户端（禁用自动重定向以防凭据泄漏）
    pub fn new(
        endpoint_url: &str,
        base_path: &str,
        username: &str,
        password: &str,
    ) -> Result<Self, WebDavError> {
        let trimmed = endpoint_url.trim();
        let parsed = Url::parse(trimmed)
            .map_err(|_| WebDavError::InvalidConfig("WebDAV 地址格式无效".into()))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(WebDavError::InvalidConfig(
                "WebDAV 地址仅支持 http:// 或 https://".into(),
            ));
        }
        if parsed.host().is_none() {
            return Err(WebDavError::InvalidConfig(
                "WebDAV 地址缺少有效主机名".into(),
            ));
        }
        if !parsed.username().is_empty() || parsed.password().is_some() || has_raw_creds(trimmed) {
            return Err(WebDavError::InvalidConfig("WebDAV 地址禁止嵌入凭据".into()));
        }
        validate_path(base_path, "base_path")?;
        let endpoint_segments = parsed
            .path_segments()
            .map(|it| {
                it.filter(|s| !s.is_empty() && *s != ".")
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let mut origin_url = parsed;
        origin_url.set_path("/");
        origin_url.set_query(None);
        origin_url.set_fragment(None);
        let client = Client::builder()
            .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
            .redirect(Policy::none())
            .build()
            .map_err(|e| WebDavError::Network(sanitize_error_message(&e.to_string(), password)))?;
        Ok(Self {
            client,
            origin_url,
            endpoint_segments,
            base_segments: clean_segments(base_path),
            username: username.to_string(),
            password: password.to_string(),
        })
    }

    fn build_url(&self, base_len: usize, extra: &[&str], slash: bool) -> Result<Url, WebDavError> {
        let mut url = self.origin_url.clone();
        let mut segs = url
            .path_segments_mut()
            .map_err(|_| WebDavError::InvalidConfig("无法构造请求路径".into()))?;
        segs.clear();
        segs.extend(&self.endpoint_segments);
        segs.extend(&self.base_segments[..base_len]);
        segs.extend(extra);
        if slash {
            segs.push("");
        }
        drop(segs);
        Ok(url)
    }

    fn resolve_rel(&self, rel_path: &str) -> Result<Url, WebDavError> {
        validate_path(rel_path, "rel_path")?;
        let segs = clean_segments(rel_path);
        if segs.is_empty() {
            return Err(WebDavError::InvalidConfig("rel_path 不能为空".into()));
        }
        let refs: Vec<&str> = segs.iter().map(String::as_str).collect();
        self.build_url(self.base_segments.len(), &refs, false)
    }

    async fn send_retry<F>(&self, mut make_req: F) -> Result<Response, WebDavError>
    where
        F: FnMut() -> reqwest::RequestBuilder,
    {
        let mut backoffs = RETRY_BACKOFFS_MS.iter().copied();
        loop {
            let mut req = make_req();
            if !self.username.is_empty() || !self.password.is_empty() {
                req = req.basic_auth(&self.username, Some(&self.password));
            }
            let resp = req.send().await.map_err(|e| {
                WebDavError::Network(sanitize_error_message(&e.to_string(), &self.password))
            })?;
            let retryable = matches!(resp.status().as_u16(), 429 | 502 | 503 | 504);
            if retryable {
                if let Some(delay_ms) = backoffs.next() {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    continue;
                }
            }
            return Ok(resp);
        }
    }

    async fn map_error(&self, resp: Response) -> WebDavError {
        let status = resp.status().as_u16();
        let raw = resp.text().await.unwrap_or_default();
        let text: String = raw.chars().take(MAX_ERROR_BODY_CHARS).collect();
        let body = if text.trim().is_empty() {
            format!("WebDAV 请求失败（HTTP {status}）")
        } else {
            text
        };
        let message = sanitize_error_message(&body, &self.password);
        match status {
            401 | 403 => WebDavError::Unauthorized(message),
            409 | 412 => WebDavError::PreconditionFailed(message),
            429 => WebDavError::RateLimited(message),
            _ => WebDavError::Http { status, message },
        }
    }

    /// 逐级 `MKCOL` 确保基准目录与 5 个标准子目录存在
    pub async fn ensure_dir_tree(&self) -> Result<(), WebDavError> {
        let mkcol = Method::from_bytes(b"MKCOL")
            .map_err(|e| WebDavError::InvalidConfig(format!("无效方法: {e}")))?;
        let base_len = self.base_segments.len();
        let mut urls = Vec::with_capacity(base_len + SYNC_SUBDIRS.len());
        for len in 1..=base_len {
            urls.push(self.build_url(len, &[], true)?);
        }
        for sub in SYNC_SUBDIRS {
            urls.push(self.build_url(base_len, &[sub], true)?);
        }
        for url in urls {
            let resp = self
                .send_retry(|| self.client.request(mkcol.clone(), url.clone()))
                .await?;
            if !matches!(resp.status().as_u16(), 200 | 201 | 204 | 301 | 302 | 405) {
                return Err(self.map_error(resp).await);
            }
        }
        Ok(())
    }

    /// 下载远端对象及其 `ETag`；`404` 返回 `Ok(None)`
    pub async fn get_bytes(
        &self,
        rel_path: &str,
    ) -> Result<Option<(Vec<u8>, Option<String>)>, WebDavError> {
        let url = self.resolve_rel(rel_path)?;
        let resp = self.send_retry(|| self.client.get(url.clone())).await?;
        if resp.status().as_u16() == 404 {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(self.map_error(resp).await);
        }
        let etag = extract_etag(resp.headers());
        let bytes = resp.bytes().await.map_err(|e| {
            WebDavError::Network(sanitize_error_message(&e.to_string(), &self.password))
        })?;
        Ok(Some((bytes.to_vec(), etag)))
    }

    /// 上传字节对象并返回新 `ETag`；若 `if_match` 有值则发送 `If-Match` 头
    pub async fn put_bytes(
        &self,
        rel_path: &str,
        bytes: &[u8],
        content_type: &str,
        if_match: Option<&str>,
    ) -> Result<Option<String>, WebDavError> {
        let url = self.resolve_rel(rel_path)?;
        let payload = bytes.to_vec();
        let ct = content_type.to_string();
        let tag = if_match
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let resp = self
            .send_retry(|| {
                let mut req = self
                    .client
                    .put(url.clone())
                    .header(CONTENT_TYPE, &ct)
                    .body(payload.clone());
                if let Some(ref etag_val) = tag {
                    req = req.header(IF_MATCH, etag_val);
                }
                req
            })
            .await?;
        if !resp.status().is_success() {
            return Err(self.map_error(resp).await);
        }
        Ok(extract_etag(resp.headers()))
    }

    /// 删除远端对象；`404` 视作幂等成功
    pub async fn delete(&self, rel_path: &str) -> Result<(), WebDavError> {
        let url = self.resolve_rel(rel_path)?;
        let resp = self.send_retry(|| self.client.delete(url.clone())).await?;
        if resp.status().as_u16() == 404 || resp.status().is_success() {
            return Ok(());
        }
        Err(self.map_error(resp).await)
    }

    /// 测试 WebDAV 连通性与目录可写性（manifest 不存在仍视为成功）
    pub async fn test_connection(&self) -> Result<(), WebDavError> {
        self.ensure_dir_tree().await?;
        let _ = self.get_bytes("manifest.json").await?;
        Ok(())
    }
}

#[cfg(test)]
#[path = "webdav_tests.rs"]
mod tests;
