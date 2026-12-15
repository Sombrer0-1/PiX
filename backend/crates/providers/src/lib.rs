//! PiX providers.

mod registry;
mod request;
mod stream;
#[cfg(test)]
mod tests;

use agent_api::{CancellationToken, Fault, Result};
pub use registry::{LEVELS, Model, Registry};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

pub struct Prompt<'a> {
    pub session_id: &'a str,
    pub model: &'a Model,
    pub system: &'a str,
    pub messages: &'a [Arc<Value>],
    pub tools: &'a [Value],
    pub level: &'a str,
}

pub struct Reply {
    pub message: Value,
    pub usage: Value,
    pub limited: bool,
}

pub struct Client(reqwest::Client);

fn network(e: reqwest::Error) -> Fault {
    if e.is_builder() {
        Fault::new("BAD_CONFIG", "模型接口参数无效。")
    } else if e.is_timeout() {
        Fault::new("TIMEOUT", "等待模型响应超时。").retry()
    } else {
        Fault::new("MODEL_ERROR", "连接模型服务失败。").retry()
    }
}

impl Client {
    pub fn new() -> Result<Self> {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(30))
            .read_timeout(Duration::from_secs(120))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(network)?;
        Ok(Self(client))
    }
    pub async fn completion(
        &self,
        prompt: Prompt<'_>,
        cancel: &CancellationToken,
        mut update: impl FnMut(&str) + Send,
    ) -> Result<Reply> {
        tokio::select! {
            biased;
            _=cancel.cancelled()=>Err(Fault::new("INTERRUPTED","已停止执行。")),
            result=self.run(prompt,&mut update)=>result,
        }
    }

    async fn run(&self, p: Prompt<'_>, update: &mut (impl FnMut(&str) + Send)) -> Result<Reply> {
        if p.model.metadata["api"] == "mock" {
            let text = p
                .messages
                .last()
                .and_then(|v| v["content"].as_str())
                .unwrap_or_default();
            let answer = format!(
                "【Mock 回复】已收到：{}",
                text.chars().take(500).collect::<String>()
            );
            let mut visible = String::new();
            for c in answer.chars() {
                if visible.len().is_multiple_of(4) {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                visible.push(c);
                update(&visible);
            }
            return Ok(Reply {
                message: json!({"role":"assistant","content":answer,"calls":[]}),
                usage: json!({}),
                limited: false,
            });
        }
        let mut response = request::request(&self.0, &p)?
            .send()
            .await
            .map_err(network)?;
        let status = response.status();
        if !status.is_success() {
            let error = Fault::new(
                "MODEL_ERROR",
                format!("模型服务返回 HTTP {}。", status.as_u16()),
            );
            return Err(
                if status.is_server_error() || matches!(status.as_u16(), 408 | 409 | 429) {
                    error.retry()
                } else {
                    error
                },
            );
        }
        let mut decoder = stream::Decoder::default();
        let mut size = 0;
        let mut event = Vec::new();
        let mut line = Vec::new();
        let mut json_body = Vec::new();
        let mut is_sse = false;
        let mut notified = 0;
        // Bytes may be cut anywhere, including inside a UTF-8 character or a CRLF pair.
        while let Some(chunk) = response.chunk().await.map_err(network)? {
            size += chunk.len();
            if size > 16 * 1024 * 1024 {
                return Err(Fault::new("LIMIT", "模型响应超过上限。"));
            }
            let mut parts = chunk.split_inclusive(|&b| b == b'\n').peekable();
            while let Some(part) = parts.next() {
                if !part.ends_with(b"\n") {
                    line.extend_from_slice(part);
                    continue;
                }
                let bytes = if line.is_empty() {
                    part
                } else {
                    line.extend_from_slice(part);
                    &line
                };
                let data = bytes.trim_ascii();
                if data.starts_with(b":")
                    || data.starts_with(b"event:")
                    || data.starts_with(b"id:")
                    || data.starts_with(b"retry:")
                {
                    is_sse = true;
                } else if let Some(payload) = data.strip_prefix(b"data:") {
                    is_sse = true;
                    let payload = payload.trim_ascii_start();
                    if event.is_empty()
                        && !payload.is_empty()
                        && parts
                            .next_if(|next| next.ends_with(b"\n") && next.trim_ascii().is_empty())
                            .is_some()
                    {
                        // A complete, single-line event is already contiguous in the chunk.
                        decoder.receive(payload, p.model)?;
                        if notified != decoder.text.len() {
                            update(&decoder.text);
                            notified = decoder.text.len();
                        }
                    } else {
                        if !event.is_empty() {
                            event.push(b'\n');
                        }
                        event.extend_from_slice(payload);
                    }
                } else if data.is_empty() && !event.is_empty() {
                    decoder.receive(&event, p.model)?;
                    if notified != decoder.text.len() {
                        update(&decoder.text);
                        notified = decoder.text.len();
                    }
                    event.clear();
                } else if !is_sse {
                    json_body.extend_from_slice(bytes);
                }
                line.clear();
            }
        }
        if let Some(payload) = line.trim_ascii().strip_prefix(b"data:") {
            event.extend_from_slice(payload.trim_ascii_start());
            is_sse = true;
        }
        if !is_sse {
            if json_body.is_empty() {
                decoder.receive(&line, p.model)?;
            } else {
                json_body.extend_from_slice(&line);
                decoder.receive(&json_body, p.model)?;
            }
        } else if !event.is_empty() {
            decoder.receive(&event, p.model)?;
        }
        if notified != decoder.text.len() {
            update(&decoder.text);
        }
        decoder.finish(p.model)
    }
}
