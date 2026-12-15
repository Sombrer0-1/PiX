use agent_api::{Fault, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use uuid::Uuid;

use crate::{Model, Reply};

fn malformed() -> Fault {
    Fault::new("MODEL_ERROR", "模型响应不完整或格式错误。")
}

#[derive(Default)]
struct Call {
    id: String,
    name: String,
    fragments: String,
    args: Option<Value>,
    signature: Option<String>,
}

impl Call {
    fn into_json(mut self) -> Result<Value> {
        if self.name.is_empty() {
            return Err(malformed());
        }
        if self.id.is_empty() {
            self.id = Uuid::new_v4().simple().to_string();
        }
        let args = if !self.fragments.trim().is_empty() {
            serde_json::from_str(&self.fragments).map_err(|_| malformed())?
        } else {
            self.args.unwrap_or_else(|| json!({}))
        };
        if !args.is_object() {
            return Err(malformed());
        }
        let mut call = json!({});
        call["id"] = self.id.into();
        call["name"] = self.name.into();
        call["arguments"] = args;
        call["signature"] = self.signature.into();
        Ok(call)
    }
}

#[derive(Default)]
pub(crate) struct Decoder {
    pub text: String,
    thinking: String,
    signature: String,
    encrypted: Vec<Value>,
    calls: BTreeMap<u64, Call>,
    usage: Value,
    done: bool,
    limited: bool,
}

fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

// Borrow simple text fragments directly from an SSE frame. Unit fields accept
// only missing/null values. Any tool, usage, finish, escaped or unusual payload
// goes through the full decoder below, including its existing error checks.
#[derive(Deserialize)]
struct ChatChunk<'a> {
    #[serde(rename = "type")]
    kind: Option<&'a str>,
    #[serde(default, rename = "error")]
    _error: (),
    #[serde(default, rename = "usage")]
    _usage: (),
    #[serde(borrow)]
    choices: [Choice<'a>; 1],
}

#[derive(Deserialize)]
struct Choice<'a> {
    #[serde(default, rename = "finish_reason")]
    _finish: (),
    #[serde(default, rename = "usage")]
    _usage: (),
    #[serde(borrow)]
    delta: Delta<'a>,
}

#[derive(Deserialize)]
struct Delta<'a> {
    content: Option<&'a str>,
    reasoning_content: Option<&'a str>,
    reasoning: Option<&'a str>,
    reasoning_text: Option<&'a str>,
    #[serde(default, rename = "tool_calls")]
    _calls: (),
}

#[derive(Deserialize)]
struct Event<'a, D> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(default, rename = "error")]
    _error: (),
    #[serde(default, rename = "usage")]
    _usage: (),
    delta: D,
}

#[derive(Deserialize)]
struct BlockDelta<'a> {
    text: Option<&'a str>,
    thinking: Option<&'a str>,
    signature: Option<&'a str>,
    #[serde(default, rename = "partial_json")]
    _partial: (),
}

impl Decoder {
    pub fn receive(&mut self, data: &[u8], model: &Model) -> Result<()> {
        if data == b"[DONE]" {
            return Ok(());
        }
        if data.trim_ascii_start().starts_with(b"{") {
            match model.metadata["api"].as_str() {
                Some("openai-completions") => {
                    if let Ok(chunk) = serde_json::from_slice::<ChatChunk>(data)
                        && chunk.kind != Some("error")
                    {
                        let delta = &chunk.choices[0].delta;
                        self.text.push_str(delta.content.unwrap_or_default());
                        if let Some(piece) = [
                            delta.reasoning_content,
                            delta.reasoning,
                            delta.reasoning_text,
                        ]
                        .into_iter()
                        .flatten()
                        .find(|s| !s.is_empty())
                        {
                            self.thinking.push_str(piece);
                        }
                        return Ok(());
                    }
                }
                Some("openai-responses") => {
                    if let Ok(event) = serde_json::from_slice::<Event<&str>>(data)
                        && event.kind == "response.output_text.delta"
                    {
                        self.text.push_str(event.delta);
                        return Ok(());
                    }
                }
                Some("anthropic-messages") => {
                    if let Ok(event) = serde_json::from_slice::<Event<BlockDelta>>(data)
                        && event.kind == "content_block_delta"
                    {
                        self.text.push_str(event.delta.text.unwrap_or_default());
                        self.thinking
                            .push_str(event.delta.thinking.unwrap_or_default());
                        self.signature
                            .push_str(event.delta.signature.unwrap_or_default());
                        return Ok(());
                    }
                }
                _ => {}
            }
        }
        let value: Value = serde_json::from_slice(data).map_err(|_| malformed())?;
        if let Some(items) = value.as_array() {
            for item in items {
                self.ingest(item, model)?
            }
        } else {
            self.ingest(&value, model)?
        }
        Ok(())
    }

    fn ingest(&mut self, v: &Value, m: &Model) -> Result<()> {
        if v["type"] == "error" || !v["error"].is_null() {
            return Err(Fault::new("MODEL_ERROR", "模型服务返回错误。"));
        }
        if v["usage"].is_object() {
            self.merge_usage(&v["usage"]);
        }
        match m.metadata["api"].as_str() {
            Some("openai-completions") => self.chat(v),
            Some("openai-responses") => self.responses(v),
            Some("anthropic-messages") => self.anthropic(v),
            Some("google-generative-ai") => self.gemini(v),
            _ => Err(malformed()),
        }
    }

    fn merge_usage(&mut self, usage: &Value) {
        if let Some(obj) = usage.as_object() {
            for (k, v) in obj {
                self.usage[k] = v.clone();
            }
        }
    }

    fn chat(&mut self, v: &Value) -> Result<()> {
        let choice = &v["choices"][0];
        if choice["usage"].is_object() {
            self.merge_usage(&choice["usage"]);
        }
        let delta = choice.get("delta").unwrap_or(&choice["message"]);
        self.text.push_str(string(&delta["content"]));
        for field in ["reasoning_content", "reasoning", "reasoning_text"] {
            let piece = string(&delta[field]);
            if !piece.is_empty() {
                self.thinking.push_str(piece);
                break;
            }
        }
        if let Some(parts) = delta["tool_calls"].as_array() {
            for (n, t) in parts.iter().enumerate() {
                let c = self
                    .calls
                    .entry(t["index"].as_u64().unwrap_or(n as u64))
                    .or_default();
                if c.id.is_empty() {
                    c.id.push_str(string(&t["id"]));
                }
                if c.name.is_empty() {
                    c.name.push_str(string(&t["function"]["name"]));
                }
                let args = &t["function"]["arguments"];
                if args.is_object() {
                    c.args = Some(args.clone());
                } else {
                    c.fragments.push_str(string(args));
                }
            }
        }
        if let Some(reason) = choice["finish_reason"].as_str() {
            self.done = true;
            match reason {
                "stop" | "end" | "tool_calls" | "function_call" => {}
                "length" => self.limited = true,
                _ => return Err(malformed()),
            }
        }
        Ok(())
    }

    fn responses(&mut self, v: &Value) -> Result<()> {
        let index = v["output_index"].as_u64().unwrap_or_default();
        match string(&v["type"]) {
            "response.output_text.delta" => self.text.push_str(string(&v["delta"])),
            "response.output_text.done" if self.text.is_empty() => {
                self.text.push_str(string(&v["text"]))
            }
            "response.output_item.added" | "response.output_item.done" => {
                let item = &v["item"];
                if item["type"] == "function_call" {
                    self.response_call(index, item);
                } else if item["type"] == "reasoning"
                    && v["type"] == "response.output_item.done"
                    && item["encrypted_content"].is_string()
                {
                    self.encrypted.push(item.clone());
                }
            }
            "response.function_call_arguments.delta" => self
                .calls
                .entry(index)
                .or_default()
                .fragments
                .push_str(string(&v["delta"])),
            "response.function_call_arguments.done" => {
                self.calls.entry(index).or_default().fragments = string(&v["arguments"]).into()
            }
            "response.completed" | "response.incomplete" | "response" => {
                self.complete_response(v)?
            }
            "response.failed" => return Err(malformed()),
            _ if v["object"] == "response" => self.complete_response(v)?,
            _ => {}
        }
        Ok(())
    }
    fn complete_response(&mut self, v: &Value) -> Result<()> {
        let obj = v.get("response").unwrap_or(v);
        self.merge_usage(&obj["usage"]);
        self.done = true;
        self.limited = obj["status"] == "incomplete" || v["type"] == "response.incomplete";
        if obj["status"] == "failed" {
            return Err(malformed());
        }
        let need_text = self.text.is_empty();
        if let Some(items) = obj["output"].as_array() {
            for (i, item) in items.iter().enumerate() {
                if item["type"] == "function_call" {
                    self.response_call(i as u64, item);
                }
                if need_text && let Some(parts) = item["content"].as_array() {
                    for part in parts {
                        self.text.push_str(string(&part["text"]));
                    }
                }
            }
        }
        Ok(())
    }
    fn response_call(&mut self, i: u64, item: &Value) {
        let c = self.calls.entry(i).or_default();
        if let Some(id) = item["call_id"].as_str() {
            c.id = id.into();
        }
        if let Some(name) = item["name"].as_str() {
            c.name = name.into();
        }
        if let Some(args) = item["arguments"].as_str().filter(|s| !s.is_empty()) {
            c.fragments = args.into();
        }
    }

    fn anthropic(&mut self, v: &Value) -> Result<()> {
        let index = v["index"].as_u64().unwrap_or_default();
        match string(&v["type"]) {
            "message_start" => self.merge_usage(&v["message"]["usage"]),
            "content_block_start" => self.anthropic_block(index, &v["content_block"]),
            "content_block_delta" => {
                let delta = &v["delta"];
                self.text.push_str(string(&delta["text"]));
                self.thinking.push_str(string(&delta["thinking"]));
                self.signature.push_str(string(&delta["signature"]));
                if let Some(json) = delta["partial_json"].as_str() {
                    self.calls
                        .entry(index)
                        .or_default()
                        .fragments
                        .push_str(json);
                }
            }
            "message_delta" => self.limited = v["delta"]["stop_reason"] == "max_tokens",
            "message_stop" => self.done = true,
            "message" => {
                if let Some(parts) = v["content"].as_array() {
                    for (i, block) in parts.iter().enumerate() {
                        self.anthropic_block(i as u64, block);
                    }
                }
                self.done = true;
                self.limited = v["stop_reason"] == "max_tokens";
            }
            _ => {}
        }
        Ok(())
    }
    fn anthropic_block(&mut self, index: u64, part: &Value) {
        if part["type"] == "tool_use" {
            self.calls.insert(
                index,
                Call {
                    id: string(&part["id"]).into(),
                    name: string(&part["name"]).into(),
                    args: part.get("input").cloned(),
                    ..Call::default()
                },
            );
        } else {
            self.text.push_str(string(&part["text"]));
            self.thinking.push_str(string(&part["thinking"]));
            self.signature.push_str(string(&part["signature"]));
        }
    }
    fn gemini(&mut self, v: &Value) -> Result<()> {
        self.merge_usage(&v["usageMetadata"]);
        let candidate = &v["candidates"][0];
        if let Some(parts) = candidate["content"]["parts"].as_array() {
            for part in parts {
                if let Some(c) = part.get("functionCall") {
                    self.calls.insert(
                        self.calls.len() as u64,
                        Call {
                            name: string(&c["name"]).into(),
                            id: string(&c["id"]).into(),
                            args: c.get("args").cloned(),
                            signature: part["thoughtSignature"].as_str().map(str::to_owned),
                            ..Call::default()
                        },
                    );
                } else if part["thought"] == true {
                    self.thinking.push_str(string(&part["text"]));
                } else {
                    self.text.push_str(string(&part["text"]));
                }
            }
        }
        if let Some(reason) = candidate["finishReason"].as_str() {
            self.done = true;
            match reason {
                "STOP" => {}
                "MAX_TOKENS" => self.limited = true,
                _ => return Err(malformed()),
            }
        }
        Ok(())
    }

    pub fn finish(self, m: &Model) -> Result<Reply> {
        if !self.done {
            return Err(malformed().retry());
        }
        if self.calls.is_empty() && self.text.is_empty() && !self.limited {
            return Err(malformed());
        }
        let calls = if self.limited {
            Vec::new()
        } else {
            self.calls
                .into_values()
                .map(Call::into_json)
                .collect::<Result<Vec<_>>>()?
        };
        let mut message = json!({"role":"assistant","model":m.id,"provider":m.provider});
        message["content"] = self.text.into();
        message["calls"] = Value::Array(calls);
        if !self.thinking.is_empty() {
            message["reasoning"] = self.thinking.into();
        }
        if !self.signature.is_empty() {
            message["signature"] = self.signature.into();
        }
        if !self.encrypted.is_empty() {
            message["encrypted"] = self.encrypted.into();
        }
        let u = &self.usage;
        let tokens = |names: &[&str]| {
            names
                .iter()
                .find_map(|name| u.pointer(name).and_then(Value::as_u64))
                .unwrap_or(0)
        };
        let cached = tokens(&[
            "/cache_read_input_tokens",
            "/input_tokens_details/cached_tokens",
            "/prompt_tokens_details/cached_tokens",
            "/prompt_cache_hit_tokens",
            "/cachedContentTokenCount",
        ]);
        let written = tokens(&[
            "/cache_creation_input_tokens",
            "/prompt_tokens_details/cache_write_tokens",
        ]);
        let mut input = tokens(&["/input_tokens", "/prompt_tokens", "/promptTokenCount"]);
        if m.metadata["api"] != "anthropic-messages" {
            input = input.saturating_sub(cached).saturating_sub(written);
        }
        let output = tokens(&[
            "/output_tokens",
            "/completion_tokens",
            "/candidatesTokenCount",
        ])
        .saturating_add(tokens(&["/thoughtsTokenCount"]));
        let mut usage =
            json!({"input":input,"output":output,"cacheRead":cached,"cacheWrite":written});
        let mut cost = 0.;
        for k in ["input", "output", "cacheRead", "cacheWrite"] {
            cost += usage[k].as_f64().unwrap_or_default()
                * m.metadata["cost"][k].as_f64().unwrap_or_default()
                / 1e6;
        }
        usage["cost"] = json!(cost);
        Ok(Reply {
            message,
            usage,
            limited: self.limited,
        })
    }
}
