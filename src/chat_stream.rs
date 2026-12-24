//! Relay only assistant text. An explicit final record distinguishes a complete
//! answer from a transport failure, including a clean EOF in the middle of a turn.
use super::{extract, upstream, BAD_RESPONSE, BODY_LIMIT, REFLECTED, REPLY_LIMIT, TOO_LONG};
use crate::{response, Body, Response, Result, StatusCode};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read};
use tokio::sync::{mpsc, OwnedSemaphorePermit};
use zeroize::Zeroizing;

// Protocol metadata can be much larger than the reply (one envelope per token).
// Keep the original 2 MiB bound on individual events and non-stream responses.
const WIRE_LIMIT: u64 = 64 * 1024 * 1024;
const INTERRUPTED: &str = "模型回答未完整接收，请重试";
const TOO_LARGE: &str = "模型服务响应过大，请缩短回答";

pub(super) fn start(body: ureq::Body, ollama: bool, key: &str, slot: OwnedSemaphorePermit) -> Response {
    let key = Zeroizing::new(key.to_owned());
    let (tx, rx) = mpsc::channel::<String>(16);
    tokio::task::spawn_blocking(move || {
        // The request permit must outlive the HTTP headers. A disconnected
        // consumer closes the bounded channel and stops the producer on send.
        let _slot = slot;
        let ndjson = matches!(body.mime_type(), Some("application/x-ndjson" | "application/ndjson"));
        let source = body.into_with_config().limit(WIRE_LIMIT).reader();
        let last = match relay(source, ollama, ndjson, &key, &tx) {
            Ok(()) => json!({"done":true}),
            Err(problem) => json!({"error":problem.1}),
        };
        let _ = tx.blocking_send(format!("{last}\n"));
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        let line = rx.recv().await?;
        Some((Ok::<_, std::convert::Infallible>(line), rx))
    });
    response(StatusCode::OK, "application/x-ndjson; charset=utf-8", Body::from_stream(stream))
}

struct Reply<'a> {
    tx: &'a mpsc::Sender<String>,
    key: &'a str,
    pending: String,
    chars: usize,
    has_text: bool,
}

impl Reply<'_> {
    fn push(&mut self, text: &str) -> Result<()> {
        self.chars += text.chars().count();
        if self.chars > REPLY_LIMIT {
            return Err(upstream(TOO_LONG));
        }
        self.has_text |= !text.trim().is_empty();
        self.pending.push_str(text);
        if !self.key.is_empty() && self.pending.contains(self.key) {
            return Err(upstream(REFLECTED));
        }
        // Hold back only a possible prefix of the ASCII API key. This also
        // covers keys spanning many events without delaying unrelated text.
        let max = self.pending.len().min(self.key.len().saturating_sub(1));
        let keep = (1..=max).rev().find(|&n| {
            self.pending.as_bytes().ends_with(&self.key.as_bytes()[..n])
        }).unwrap_or(0);
        self.flush(self.pending.len() - keep)
    }

    fn flush(&mut self, end: usize) -> Result<()> {
        if end > 0 {
            let event = json!({"delta": &self.pending[..end]});
            self.tx.blocking_send(format!("{event}\n")).map_err(|_| upstream(INTERRUPTED))?;
            self.pending.drain(..end);
        }
        Ok(())
    }

    fn finish(&mut self) -> Result<()> {
        if !self.has_text {
            return Err(upstream(BAD_RESPONSE));
        }
        self.flush(self.pending.len())
    }
}

fn validate(data: &Value, ollama: bool) -> Result<()> {
    if !data["error"].is_null() {
        return Err(upstream(INTERRUPTED));
    }
    let reason = if ollama { &data["done_reason"] } else { &data["choices"][0]["finish_reason"] };
    if !reason.is_null() && reason != "stop" {
        return Err(upstream(INTERRUPTED));
    }
    Ok(())
}

fn delta(data: &Value, ollama: bool, reply: &mut Reply<'_>) -> Result<()> {
    validate(data, ollama)?;
    let message = if ollama {
        if data["done"] == true && data["message"].is_null() {
            return Ok(());
        }
        &data["message"]
    } else {
        // Usage-only and role-only events carry no assistant text.
        let choices = data["choices"].as_array().ok_or_else(|| upstream(BAD_RESPONSE))?;
        let Some(choice) = choices.first() else { return Ok(()) };
        if choice["finish_reason"] == "stop" && choice["delta"].is_null() {
            return Ok(());
        }
        &choice["delta"]
    };
    if !message.is_object() {
        return Err(upstream(BAD_RESPONSE));
    }
    match &message["content"] {
        Value::String(text) => reply.push(text),
        Value::Null => Ok(()),
        _ => Err(upstream(BAD_RESPONSE)),
    }
}

fn relay(source: impl Read, ollama: bool, ndjson: bool, key: &str, tx: &mpsc::Sender<String>) -> Result<()> {
    let mut reader = BufReader::new(source);
    let mut reply = Reply { tx, key, pending: String::new(), chars: 0, has_text: false };
    let mut first = true;
    let mut line = String::new();
    let mut event = String::new();
    loop {
        if tx.is_closed() {
            return Err(upstream(INTERRUPTED));
        }
        line.clear();
        let n = (&mut reader).take(BODY_LIMIT + 1).read_line(&mut line)
            .map_err(|_| upstream(INTERRUPTED))?;
        if n == 0 {
            return Err(upstream(INTERRUPTED));
        }
        if n as u64 > BODY_LIMIT {
            return Err(upstream(TOO_LARGE));
        }
        let item = line.trim().trim_start_matches('\u{feff}');
        if item.is_empty() {
            if !event.is_empty() {
                let data = serde_json::from_str(&event).map_err(|_| upstream(BAD_RESPONSE))?;
                delta(&data, false, &mut reply)?;
                event.clear();
            }
            continue;
        }
        // Some servers accept stream:true but still return one ordinary JSON
        // body. Use that same response, including pretty-printed JSON.
        if first && item.starts_with('{') && !(ollama && (ndjson ||
            serde_json::from_str::<Value>(item).is_ok_and(|v| v.get("done").is_some()))) {
            reader.take(BODY_LIMIT + 1 - n as u64).read_to_string(&mut line)
                .map_err(|_| upstream(INTERRUPTED))?;
            if line.len() as u64 > BODY_LIMIT {
                return Err(upstream(TOO_LARGE));
            }
            let data: Value = serde_json::from_str(line.trim_start_matches('\u{feff}'))
                .map_err(|_| upstream(BAD_RESPONSE))?;
            validate(&data, ollama)?;
            if ollama && data.get("done").is_some() && data["done"] != true {
                return Err(upstream(INTERRUPTED));
            }
            let result = extract(&data, ollama, false)?;
            reply.push(result["reply"].as_str().ok_or_else(|| upstream(BAD_RESPONSE))?)?;
            return reply.finish();
        }
        first = false;
        if ollama {
            let data: Value = serde_json::from_str(item).map_err(|_| upstream(BAD_RESPONSE))?;
            delta(&data, true, &mut reply)?;
            if data["done"] == true {
                return reply.finish();
            }
        } else {
            if item.starts_with(':') || item.starts_with("id:") || item.starts_with("retry:") {
                continue;
            }
            if let Some(name) = item.strip_prefix("event:") {
                if name.trim() == "error" {
                    return Err(upstream(INTERRUPTED));
                }
                continue;
            }
            let part = item.strip_prefix("data:").ok_or_else(|| upstream(BAD_RESPONSE))?.trim_start();
            if event.is_empty() {
                if part.is_empty() { continue; }
                if part == "[DONE]" { return reply.finish(); }
                // Process complete events immediately. For multi-line SSE
                // collect the remainder and parse once at the blank separator.
                match serde_json::from_str(part) {
                    Ok(data) => {
                        delta(&data, false, &mut reply)?;
                        continue;
                    }
                    Err(e) if e.is_eof() => {}
                    Err(_) => return Err(upstream(BAD_RESPONSE)),
                }
            }
            if event.len() + part.len() + 1 > BODY_LIMIT as usize {
                return Err(upstream(TOO_LARGE));
            }
            event.push_str(part);
            event.push('\n');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(input: &str, ollama: bool, ndjson: bool, key: &str) -> (String, Option<&'static str>) {
        let (tx, mut rx) = mpsc::channel(16);
        let error = relay(input.as_bytes(), ollama, ndjson, key, &tx).err().map(|e| e.1);
        let mut text = String::new();
        while let Ok(line) = rx.try_recv() {
            let event: Value = serde_json::from_str(&line).unwrap();
            text.push_str(event["delta"].as_str().unwrap());
        }
        (text, error)
    }

    #[test]
    fn forwards_openai_text_preserving_whitespace() {
        let input = concat!(
            ": heartbeat\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\r\n\r\n",
            "data: {\"choices\":[\n",
            "data: {\"delta\":{\"content\":\"第一行\\n\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"  第二行\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{}}\n\n",
            "data: [DONE]\n\n"
        );
        assert_eq!(run(input, false, false, ""), ("第一行\n  第二行".to_owned(), None));
    }

    #[test]
    fn emits_before_completion_even_when_utf8_is_split_across_reads() {
        struct Source<'a> {
            bytes: &'a [u8],
            rx: mpsc::Receiver<String>,
            checked: bool,
        }
        impl Read for Source<'_> {
            fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
                if self.bytes.starts_with(b"data: [DONE]") {
                    let first: Value = serde_json::from_str(&self.rx.try_recv().unwrap()).unwrap();
                    assert_eq!(first["delta"], "地钱");
                    self.checked = true;
                }
                let n = out.len().min(1);
                self.bytes.read(&mut out[..n])
            }
        }
        let input = "data: {\"choices\":[{\"delta\":{\"content\":\"地钱\"}}]}\n\ndata: [DONE]\n\n";
        let (tx, rx) = mpsc::channel(4);
        let mut source = Source { bytes: input.as_bytes(), rx, checked: false };
        assert!(relay(&mut source, false, false, "fixture-key", &tx).is_ok());
        assert!(source.checked);
    }

    #[test]
    fn accepts_ollama_final_text_and_plain_json_without_a_second_request() {
        let ndjson = concat!(
            "{\"message\":{\"content\":\"地\"},\"done\":false}\n",
            "{\"message\":{\"content\":\"钱\"},\"done\":true}\n"
        );
        assert_eq!(run(ndjson, true, true, ""), ("地钱".to_owned(), None));
        assert_eq!(run("{\n\"message\":{\"content\":\"回答\"}\n}", true, false, ""),
                   ("回答".to_owned(), None));
        assert_eq!(run(r#"{"choices":[{"message":{"content":"ok"}}]}"#, false, false, ""),
                   ("ok".to_owned(), None));
    }

    #[test]
    fn protects_a_reflected_key_across_deltas_without_buffering_unrelated_text() {
        let (tx, mut rx) = mpsc::channel(4);
        let mut reply = Reply { tx: &tx, key: "sk-sk-secret", pending: String::new(), chars: 0, has_text: false };
        assert!(reply.push("回复 sk-").is_ok());
        let first: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        assert_eq!(first["delta"], "回复 ");
        assert!(reply.push("sk-").is_ok());
        assert!(reply.push("se").is_ok());
        assert_eq!(reply.push("cret").err().map(|e| e.1), Some(REFLECTED));
        assert!(rx.try_recv().is_err());
        let benign = "data: {\"choices\":[{\"delta\":{\"content\":\"ok sk-\"}}]}\n\ndata: [DONE]\n\n";
        assert_eq!(run(benign, false, false, "sk-key"), ("ok sk-".to_owned(), None));
    }

    #[test]
    fn incomplete_or_filtered_turns_never_finish() {
        let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n";
        assert_eq!(run(sse, false, false, ""), ("partial".to_owned(), Some(INTERRUPTED)));
        let filtered = format!("{sse}data: {{\"choices\":[{{\"finish_reason\":\"length\"}}]}}\n\ndata: [DONE]\n\n");
        assert_eq!(run(&filtered, false, false, "").1, Some(INTERRUPTED));
        let ndjson = r#"{"message":{"content":"partial"},"done":false}"#;
        assert_eq!(run(ndjson, true, false, "").1, Some(INTERRUPTED));
        assert_eq!(run("{\"error\":\"private prompt\"}\n", true, true, "").1, Some(INTERRUPTED));
        assert_eq!(run("data: [DONE]\n\n", false, false, "").1, Some(BAD_RESPONSE));
    }

    #[test]
    fn length_is_counted_in_characters_across_frames() {
        let input = format!("{}\n{}\n",
            json!({"message":{"content":"图".repeat(REPLY_LIMIT)},"done":false}),
            json!({"message":{"content":"!"},"done":true}));
        let (text, error) = run(&input, true, true, "");
        assert_eq!(text.chars().count(), REPLY_LIMIT);
        assert_eq!(error, Some(TOO_LONG));
    }
}
