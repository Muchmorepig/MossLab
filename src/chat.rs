//! Stateless model relay. The caller resolves stored credentials before making a request.
use super::{bad, field, json_response, Problem, Response, Result, StatusCode};
use serde_json::{json, Value};
use std::time::Duration;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use url::{Host, Url};

#[path = "chat_stream.rs"]
mod stream;

const BAD_URL: &str = "请填写有效的模型服务基础地址，地址中不能含账号、密码、查询参数或片段";
const BAD_RESPONSE: &str = "模型服务返回格式异常，请检查接口类型和基础地址";
const TIMEOUT: &str = "模型服务请求超时，请稍后重试";
const BODY_LIMIT: u64 = 2 * 1024 * 1024;
const REPLY_LIMIT: usize = 100_000;
const TOO_LONG: &str = "模型回答超过 10 万字符，请要求模型缩短回答";
const REFLECTED: &str = "服务返回了密钥内容，已拦截。请检查服务地址并更换密钥。";

fn checked_url(raw: &str) -> Result<Url> {
    let authority = raw.split_once("://").map(|(_, rest)| rest.split('/').next().unwrap_or(""));
    if raw.len() > 2000 || !raw.bytes().all(|b| b.is_ascii_graphic())
        || raw.contains(['\\', '?', '#'])
        || !authority.is_some_and(|h| !h.is_empty() && !h.contains(['@', '%']))
    {
        return Err(bad(BAD_URL));
    }
    let url = Url::parse(raw).map_err(|_| bad(BAD_URL))?;
    let local = match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        Some(Host::Domain(name)) => name == "localhost",
        None => return Err(bad(BAD_URL)),
    };
    if !matches!(url.scheme(), "http" | "https") || url.port() == Some(0) {
        return Err(bad(BAD_URL));
    }
    if !local && url.scheme() != "https" {
        return Err(bad("远程模型服务需要 HTTPS，也可通过 SSH 隧道连接本机端口"));
    }
    Ok(url)
}

pub(super) fn validate_url(base_url: &str) -> Result<()> {
    checked_url(base_url).map(|_| ())
}

// Rebuild the outgoing payload so provider settings, keys and unknown fields
// (including any model tools) cannot be forwarded as part of a conversation.
fn payload(obj: &Value, streaming: bool) -> Result<Value> {
    let model = field(obj, "model", 256, false)?;
    if model.chars().any(char::is_control) {
        return Err(bad("模型名称含有无效字符"));
    }
    let items = obj["messages"].as_array()
        .filter(|m| (1..=32).contains(&m.len())).ok_or_else(|| bad("请提供 1 至 32 条消息"))?;
    let mut messages = Vec::with_capacity(items.len());
    let mut total = 0;
    for item in items {
        let role = item["role"].as_str().unwrap_or("");
        let content = item["content"].as_str().unwrap_or("");
        if !matches!(role, "user" | "assistant" | "system") || content.trim().is_empty() {
            return Err(bad("消息角色无效或内容为空"));
        }
        total += content.chars().count();
        if total > 120_000 {
            return Err(bad("对话内容超过 12 万字符，请减少附带的资料"));
        }
        messages.push(json!({"role": role, "content": content}));
    }
    let mut body = json!({"model": model, "messages": messages, "stream": streaming});
    // Only the fixed, local agenda endpoint opts into Ollama JSON mode.
    if !streaming && obj["agenda_json"] == true && obj["provider"] == "ollama"
        && obj["base_url"] == "http://127.0.0.1:11434" {
        body["format"] = json!("json");
    }
    Ok(body)
}

fn upstream(message: &'static str) -> Problem {
    Problem(StatusCode::BAD_GATEWAY, message)
}

// Provider diagnostics can echo credentials or private prompt data. Never
// expose their bodies or raw transport errors to the UI or service log.
fn network_error(error: ureq::Error) -> Problem {
    match error {
        ureq::Error::Timeout(_) => Problem(StatusCode::GATEWAY_TIMEOUT, TIMEOUT),
        ureq::Error::BodyExceedsLimit(_) => upstream("模型服务响应超过 2 MiB，请缩短回答"),
        _ => upstream("无法连接模型服务，请检查地址、网络和服务是否已启动"),
    }
}

fn status_error(status: u16) -> Problem {
    match status {
        300..=399 => upstream("模型服务要求重定向，请直接填写最终的基础地址"),
        401 | 403 => Problem(if status == 401 { StatusCode::UNAUTHORIZED } else { StatusCode::FORBIDDEN },
                             "模型服务拒绝访问，请检查 API 密钥和模型权限"),
        404 => upstream("接口或模型不存在，请检查基础地址和模型名称"),
        408 | 504 => Problem(StatusCode::GATEWAY_TIMEOUT, TIMEOUT),
        429 => Problem(StatusCode::TOO_MANY_REQUESTS, "模型服务请求过多或额度不足，请稍后重试"),
        400..=499 => upstream("模型服务未接受请求，请检查模型名称和上下文长度"),
        _ => upstream("模型服务暂时不可用，请稍后重试"),
    }
}

fn extract(data: &Value, ollama: bool, listing: bool) -> Result<Value> {
    if listing {
        let key = if ollama { "models" } else { "data" };
        let items = data[key].as_array().ok_or_else(|| upstream(BAD_RESPONSE))?;
        let mut models = Vec::new();
        for item in items {
            let name = if ollama { &item["name"] } else { &item["id"] };
            let Some(name) = name.as_str() else { continue };
            if name.trim().is_empty() || name.chars().count() > 256 || name.chars().any(char::is_control) {
                continue;
            }
            if ollama && (item["remote_host"].as_str().is_some_and(|s| !s.is_empty())
                || item["remote_model"].as_str().is_some_and(|s| !s.is_empty()) || name.ends_with(":cloud")) {
                continue;
            }
            models.push(name);
        }
        return Ok(json!({"models": models}));
    }
    let msg = if ollama { &data["message"] } else { &data["choices"][0]["message"] };
    let reply = msg["content"].as_str().map(str::trim)
        .filter(|s| !s.is_empty()).ok_or_else(|| upstream(BAD_RESPONSE))?;
    if reply.chars().count() > REPLY_LIMIT {
        return Err(upstream(TOO_LONG));
    }
    Ok(json!({"reply": reply}))
}

pub(super) fn handle(path: &str, obj: &Value, stored: Option<&str>,
                     slot: tokio::sync::OwnedSemaphorePermit) -> Result<Response> {
    let ollama = match obj["provider"].as_str() {
        Some("ollama") => true,
        Some("openai") => false,
        _ => return Err(bad("请选择支持的模型服务类型")),
    };
    let base = checked_url(field(obj, "base_url", 2000, false)?)?;
    let key = stored.unwrap_or(field(obj, "api_key", 4096, true)?);
    let listing = path == "/api/chat/models";
    let streaming = !listing && obj["stream"] == true;
    let accept = match (streaming, ollama) {
        (true, true) => "application/x-ndjson, application/json",
        (true, false) => "text/event-stream, application/json",
        _ => "application/json",
    };
    let suffix = match (ollama, listing) {
        (true, true) => "/api/tags",
        (true, false) => "/api/chat",
        (false, true) => "/models",
        (false, false) => "/chat/completions",
    };
    let uri = format!("{}{suffix}", base.as_str().trim_end_matches('/'));
    let mut req = ureq::http::Request::builder().uri(uri)
        .header("Accept", accept).header("Accept-Encoding", "identity");
    if !key.is_empty() {
        if !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(bad("API 密钥格式无效"));
        }
        let mut value = ureq::http::HeaderValue::from_str(&format!("Bearer {key}"))
            .map_err(|_| bad("API 密钥格式无效"))?;
        value.set_sensitive(true);
        req = req.header("Authorization", value);
    }
    let config = ureq::Agent::config_builder()
        .tls_config(TlsConfig::builder()
            .provider(TlsProvider::NativeTls)
            .root_certs(RootCerts::PlatformVerifier)
            .build())
        .proxy(None)
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(if listing { 15 } else { 240 })))
        .timeout_connect(Some(Duration::from_secs(10)))
        .build();
    let agent = ureq::Agent::new_with_config(config);
    let mut response = if listing {
        agent.run(req.method("GET").body(()).map_err(|_| bad(BAD_URL))?)
    } else {
        let body = payload(obj, streaming)?.to_string();
        agent.run(req.method("POST").header("Content-Type", "application/json")
            .body(body).map_err(|_| bad(BAD_URL))?)
    }.map_err(network_error)?;
    if !response.status().is_success() {
        return Err(status_error(response.status().as_u16()));
    }
    if streaming {
        return Ok(stream::start(response.into_body(), ollama, key, slot));
    }
    let bytes = response.body_mut().with_config().limit(BODY_LIMIT).read_to_vec().map_err(network_error)?;
    let data = serde_json::from_slice(&bytes).map_err(|_| upstream(BAD_RESPONSE))?;
    let result = extract(&data, ollama, listing)?;
    // Never pass a reflected bearer token to the WebView or chat archive.
    if !key.is_empty() && (result["reply"].as_str().is_some_and(|r| r.contains(key))
        || result["models"].as_array().is_some_and(|items| items.iter().any(|item|
            item.as_str().is_some_and(|name| name.contains(key))))) {
        return Err(upstream(REFLECTED));
    }
    Ok(json_response(StatusCode::OK, result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agenda_json_requires_fixed_local_ollama_and_explicit_opt_in() {
        let mut obj = json!({
            "provider":"ollama", "base_url":"http://127.0.0.1:11434", "model":"local",
            "messages":[{"role":"user", "content":"fixture"}], "format":"unsafe", "tools":[{}]
        });
        assert!(payload(&obj, false).ok().unwrap().get("format").is_none());
        obj["agenda_json"] = json!(true);
        let body = payload(&obj, false).ok().unwrap();
        assert_eq!(body["format"], "json");
        assert!(body.get("agenda_json").is_none() && body.get("tools").is_none());
        assert!(payload(&obj, true).ok().unwrap().get("format").is_none());
        obj["provider"] = json!("openai");
        assert!(payload(&obj, false).ok().unwrap().get("format").is_none());
        obj["provider"] = json!("ollama");
        obj["base_url"] = json!("https://example.invalid");
        assert!(payload(&obj, false).ok().unwrap().get("format").is_none());
    }

    #[test]
    fn ollama_list_omits_remote_aliases() {
        let registry = json!({"models":[{"name":"local"}, {"name":"tagged:cloud"},
            {"name":"hosted","remote_host":"https://example.invalid"}, {"name":"alias","remote_model":"other"}]});
        assert_eq!(extract(&registry, true, true).ok().unwrap()["models"], json!(["local"]));
    }
}
