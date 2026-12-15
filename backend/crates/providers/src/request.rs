//! Project the same ordered conversation onto the four upstream wire formats.
use agent_api::{Fault, Result};
use reqwest::{Client, RequestBuilder, Url};
use serde::Serialize;
use serde::ser::{SerializeMap, Serializer};
use serde_json::{Value, json};

use crate::registry::resolve;
use crate::{Model, Prompt};

// Serialize directly from the shared transcript. Only protocol-specific fields
// need storage; message text, reasoning and file contents stay borrowed.
struct Body<'a> {
    fields: Value,
    key: &'static str,
    messages: Vec<Message<'a>>,
}

impl Serialize for Body<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let fields = self.fields.as_object().unwrap();
        let mut map = serializer.serialize_map(Some(fields.len()))?;
        for (key, field) in fields {
            if key == self.key && field.is_null() {
                map.serialize_entry(key, &self.messages)?;
            } else {
                map.serialize_entry(key, field)?;
            }
        }
        map.end()
    }
}

#[derive(Serialize)]
#[serde(untagged)]
enum Message<'a> {
    Generated(Value),
    Original(&'a Value),
    Chat {
        content: Content<'a>,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<&'a Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reasoning_content: Option<&'a str>,
        role: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_call_id: Option<&'a Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_calls: Option<Vec<Value>>,
    },
    Output {
        call_id: &'a Value,
        output: &'a Value,
        r#type: &'static str,
    },
    Response {
        content: Content<'a>,
        role: &'static str,
    },
    Gemini {
        parts: Vec<Part<'a>>,
        role: &'static str,
    },
}

#[derive(Serialize)]
#[serde(untagged)]
enum Content<'a> {
    Text(&'a Value),
    Parts(Vec<Part<'a>>),
}

#[derive(Serialize)]
#[serde(untagged)]
enum Part<'a> {
    Generated(Value),
    Text {
        text: &'a Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        r#type: Option<&'static str>,
    },
    ToolResult {
        content: &'a Value,
        is_error: bool,
        tool_use_id: &'a Value,
        r#type: &'static str,
    },
    Thinking {
        signature: &'a Value,
        thinking: &'a Value,
        r#type: &'static str,
    },
    Image {
        source: ImageSource<'a>,
        r#type: &'static str,
    },
    Inline {
        #[serde(rename = "inlineData")]
        inline_data: InlineData<'a>,
    },
}

#[derive(Serialize)]
struct ImageSource<'a> {
    data: &'a Value,
    media_type: &'a Value,
    r#type: &'static str,
}

#[derive(Serialize)]
struct InlineData<'a> {
    data: &'a Value,
    #[serde(rename = "mimeType")]
    mime_type: &'a Value,
}

fn bad_config() -> Fault {
    Fault::new("BAD_CONFIG", "模型配置或认证信息无效。")
}

pub(crate) fn request(client: &Client, p: &Prompt<'_>) -> Result<RequestBuilder> {
    let m = p.model;
    let meta = &m.metadata;
    let url = meta["baseUrl"]
        .as_str()
        .ok_or_else(bad_config)?
        .trim_end_matches('/');
    let max = meta["maxTokens"].as_u64().unwrap_or(8192).max(1);
    let thinking = meta["thinkingLevelMap"][p.level]
        .as_str()
        .unwrap_or(p.level);
    let (address, body) = match meta["api"].as_str() {
        Some("openai-completions") => (format!("{url}/chat/completions"), chat(p, thinking, max)),
        Some("openai-responses") => (format!("{url}/responses"), responses(p, thinking, max)),
        Some("anthropic-messages") => {
            let suffix = if url.ends_with("/v1") {
                "/messages"
            } else {
                "/v1/messages"
            };
            (format!("{url}{suffix}"), anthropic(p, thinking, max))
        }
        Some("google-generative-ai") => {
            let mut endpoint = Url::parse(url).map_err(|_| bad_config())?;
            let add_version = matches!(endpoint.path(), "" | "/");
            let mut path = endpoint.path_segments_mut().map_err(|_| bad_config())?;
            path.pop_if_empty();
            if add_version {
                path.push("v1beta");
            }
            path.push("models").push(&format!(
                "{}:streamGenerateContent",
                m.id.trim_start_matches("models/")
            ));
            drop(path);
            endpoint.set_query(Some("alt=sse"));
            (endpoint.to_string(), gemini(p, thinking, max))
        }
        _ => return Err(bad_config()),
    };
    let mut req = client.post(address);
    // Go uses a stable, non-secret conversation ID for routing and prompt caching.
    let go = m.provider == "opencode-go"
        || url.starts_with("https://opencode.ai/zen/go/")
        || url.starts_with("https://opencode.ai/inference/go/");
    if go {
        req = req.header("x-opencode-session", p.session_id).header(
            "user-agent",
            concat!("pix-lite/", env!("CARGO_PKG_VERSION")),
        );
    }
    if meta["api"] == "anthropic-messages" {
        req = req.header("anthropic-version", "2023-06-01");
    }
    if let Some(headers) = meta["headers"].as_object() {
        for (name, v) in headers {
            if go
                && (name.eq_ignore_ascii_case("x-opencode-session")
                    || name.eq_ignore_ascii_case("user-agent"))
            {
                continue;
            }
            let value = resolve(v.as_str().ok_or_else(bad_config)?).ok_or_else(bad_config)?;
            req = req.header(name.as_str(), value);
        }
    }
    let has_header = |name: &str| {
        meta["headers"]
            .as_object()
            .is_some_and(|h| h.keys().any(|n| n.eq_ignore_ascii_case(name)))
    };
    if !has_header("authorization") {
        if meta["api"] == "google-generative-ai" && meta["authHeader"] != true {
            if !has_header("x-goog-api-key") {
                req = req.header("x-goog-api-key", &*m.key);
            }
        } else if meta["api"] == "anthropic-messages"
            && meta["authHeader"] != true
            && !m.key.starts_with("sk-ant-oat")
        {
            if !has_header("x-api-key") {
                req = req.header("x-api-key", &*m.key);
            }
        } else {
            req = req.bearer_auth(&*m.key);
        }
    }
    Ok(req.json(&body))
}

fn same_model(msg: &Value, model: &Model) -> bool {
    msg["provider"] == model.provider && msg["model"] == model.id
}

fn images<'a>(msg: &'a Value, model: &Model) -> &'a [Value] {
    if model.supports_images() {
        msg["images"].as_array().map_or(&[], Vec::as_slice)
    } else {
        &[]
    }
}

fn data_url(img: &Value) -> String {
    format!(
        "data:{};base64,{}",
        img["mimeType"].as_str().unwrap_or("image/png"),
        img["data"].as_str().unwrap_or("")
    )
}

fn chat<'a>(p: &'a Prompt<'_>, effort: &str, max: u64) -> Body<'a> {
    let m = p.model;
    let meta = &m.metadata;
    let compat = &meta["compat"];
    let deep = m.provider == "deepseek" || compat["thinkingFormat"] == "deepseek";
    let system_role = if meta["reasoning"] == true
        && compat["supportsDeveloperRole"]
            .as_bool()
            .unwrap_or(m.provider == "openai")
    {
        "developer"
    } else {
        "system"
    };
    let mut messages = Vec::with_capacity(p.messages.len() + 1);
    messages.push(Message::Generated(
        json!({"role":system_role,"content":p.system}),
    ));
    for msg in p.messages {
        let role = msg["role"].as_str().unwrap_or_default();
        let mut content = Content::Text(&msg["content"]);
        let (mut name, mut reasoning_content, mut tool_calls, mut tool_call_id) =
            (None, None, None, None);
        match role {
            "user" => {
                let imgs = images(msg, m);
                if !imgs.is_empty() {
                    let mut parts = vec![Part::Text {
                        text: &msg["content"],
                        r#type: Some("text"),
                    }];
                    parts.extend(imgs.iter().map(|img| {
                        let mut part = json!({"type":"image_url"});
                        part["image_url"]["url"] = data_url(img).into();
                        Part::Generated(part)
                    }));
                    content = Content::Parts(parts);
                }
            }
            "assistant" => {
                if let Some(calls) = msg["calls"].as_array().filter(|a| !a.is_empty()) {
                    tool_calls = Some(calls.iter().map(|c| {
                        let mut call = json!({"type":"function","id":c["id"],"function":{"name":c["name"]}});
                        call["function"]["arguments"] = c["arguments"].to_string().into();
                        call
                    }).collect());
                }
                if same_model(msg, m) && msg["reasoning"].as_str().is_some_and(|v| !v.is_empty()) {
                    reasoning_content = msg["reasoning"].as_str();
                } else if meta["reasoning"] == true
                    && (deep || compat["requiresReasoningContentOnAssistantMessages"] == true)
                {
                    reasoning_content = Some("");
                }
            }
            "tool" => {
                tool_call_id = Some(&msg["id"]);
                if compat["requiresToolResultName"] == true {
                    name = Some(&msg["name"]);
                }
            }
            _ => continue,
        }
        messages.push(Message::Chat {
            content,
            name,
            reasoning_content,
            role,
            tool_call_id,
            tool_calls,
        });
    }
    let mut body = json!({"model":m.id,"stream":true,"messages":null});
    if compat["supportsUsageInStreaming"] != false {
        body["stream_options"] = json!({"include_usage":true});
    }
    let field = compat["maxTokensField"]
        .as_str()
        .unwrap_or(if m.provider == "openai" {
            "max_completion_tokens"
        } else {
            "max_tokens"
        });
    body[field] = json!(max);
    if compat["supportsStore"] == true || m.provider == "openai" {
        body["store"] = json!(false);
    }
    if !p.tools.is_empty() {
        body["tools"] = p
            .tools
            .iter()
            .map(|t| json!({"type":"function","function":t}))
            .collect();
    }
    if meta["reasoning"] == true {
        let on = p.level != "off";
        let mut send_effort = on && compat["supportsReasoningEffort"] != false;
        let default_format = if deep {
            "deepseek"
        } else if m.provider == "openrouter" {
            "openrouter"
        } else {
            "openai"
        };
        match compat["thinkingFormat"].as_str().unwrap_or(default_format) {
            "zai" | "qwen" => {
                body["enable_thinking"] = json!(on);
                send_effort = false;
            }
            "qwen-chat-template" => {
                body["chat_template_kwargs"] =
                    json!({"enable_thinking":on,"preserve_thinking":true});
                send_effort = false;
            }
            "deepseek" => body["thinking"] = json!({"type":if on{"enabled"}else{"disabled"}}),
            "openrouter" => {
                body["reasoning"] = json!({"effort":if on{effort}else{"none"}});
                send_effort = false;
            }
            "together" => {
                body["reasoning"] = json!({"enabled":on});
                send_effort = false;
            }
            _ => {}
        }
        if send_effort || (!on && meta["thinkingLevelMap"]["off"].is_string()) {
            body["reasoning_effort"] = json!(effort);
        }
    }
    Body {
        fields: body,
        key: "messages",
        messages,
    }
}

fn responses<'a>(p: &'a Prompt<'_>, effort: &str, max: u64) -> Body<'a> {
    let mut input = Vec::with_capacity(p.messages.len());
    for msg in p.messages {
        match msg["role"].as_str() {
            Some("tool") => input.push(Message::Output {
                call_id: &msg["id"],
                output: &msg["content"],
                r#type: "function_call_output",
            }),
            Some("assistant") => {
                if same_model(msg, p.model)
                    && let Some(blocks) = msg["encrypted"].as_array()
                {
                    input.extend(blocks.iter().map(Message::Original));
                }
                if msg["content"].as_str().is_some_and(|s| !s.is_empty()) {
                    input.push(Message::Response {
                        role: "assistant",
                        content: Content::Text(&msg["content"]),
                    });
                }
                if let Some(calls) = msg["calls"].as_array() {
                    input.extend(calls.iter().map(|c| {
                        let mut call =
                            json!({"type":"function_call","call_id":c["id"],"name":c["name"]});
                        call["arguments"] = c["arguments"].to_string().into();
                        Message::Generated(call)
                    }));
                }
            }
            _ => {
                let mut parts = vec![Part::Text {
                    text: &msg["content"],
                    r#type: Some("input_text"),
                }];
                parts.extend(images(msg, p.model).iter().map(|img| {
                    let mut part = json!({"type":"input_image"});
                    part["image_url"] = data_url(img).into();
                    Part::Generated(part)
                }));
                input.push(Message::Response {
                    role: "user",
                    content: Content::Parts(parts),
                });
            }
        }
    }
    let mut body = json!({"model":p.model.id,"instructions":p.system,"store":false,"stream":true,"max_output_tokens":max,"input":null});
    if !p.tools.is_empty() {
        body["tools"] = p
            .tools
            .iter()
            .map(|t| {
                let mut tool = t.clone();
                tool["type"] = json!("function");
                tool["strict"] = json!(false);
                tool
            })
            .collect();
    }
    if p.model.metadata["reasoning"] == true && effort != "off" {
        body["reasoning"] = json!({"effort":effort});
        body["include"] = json!(["reasoning.encrypted_content"]);
    }
    Body {
        fields: body,
        key: "input",
        messages: input,
    }
}

fn budget(level: &str) -> u64 {
    match level {
        "off" => 0,
        "minimal" => 1024,
        "low" => 2048,
        "medium" => 8192,
        _ => 16384,
    }
}

fn anthropic<'a>(p: &'a Prompt<'_>, effort: &str, max: u64) -> Body<'a> {
    let mut messages = Vec::with_capacity(p.messages.len());
    for msg in p.messages {
        let mut parts = vec![];
        let role = if msg["role"] == "assistant" {
            "assistant"
        } else {
            "user"
        };
        if msg["role"] == "tool" {
            parts.push(Part::ToolResult {
                content: &msg["content"],
                is_error: msg["error"] == true,
                tool_use_id: &msg["id"],
                r#type: "tool_result",
            });
        } else {
            if same_model(msg, p.model) && msg["signature"].is_string() {
                parts.push(Part::Thinking {
                    signature: &msg["signature"],
                    thinking: &msg["reasoning"],
                    r#type: "thinking",
                });
            }
            if msg["content"].as_str().is_some_and(|v| !v.is_empty()) {
                parts.push(Part::Text {
                    text: &msg["content"],
                    r#type: Some("text"),
                });
            }
            parts.extend(images(msg, p.model).iter().map(|img| Part::Image {
                source: ImageSource {
                    data: &img["data"],
                    media_type: &img["mimeType"],
                    r#type: "base64",
                },
                r#type: "image",
            }));
            if let Some(calls) = msg["calls"].as_array() {
                parts.extend(calls.iter().map(|c|Part::Generated(json!({"type":"tool_use","id":c["id"],"name":c["name"],"input":c["arguments"]}))));
            }
        }
        if let Some(Message::Response {
            role: previous,
            content: Content::Parts(existing),
        }) = messages.last_mut()
            && *previous == role
        {
            existing.extend(parts);
        } else if !parts.is_empty() {
            messages.push(Message::Response {
                role,
                content: Content::Parts(parts),
            });
        }
    }
    let mut body = json!({"system":p.system,"model":p.model.id,"stream":true,"max_tokens":max,"messages":null});
    if !p.tools.is_empty() {
        body["tools"]=p.tools.iter().map(|t|json!({"name":t["name"],"description":t["description"],"input_schema":t["parameters"]})).collect();
    }
    if p.level != "off" {
        if p.model.metadata["thinkingLevelMap"][p.level].is_string() {
            body["thinking"] = json!({"type":"adaptive"});
            body["output_config"] = json!({"effort":effort});
        } else if max >= 2048 {
            body["thinking"] =
                json!({"type":"enabled","budget_tokens":budget(p.level).min(max-1024)});
        }
    }
    Body {
        fields: body,
        key: "messages",
        messages,
    }
}

fn gemini<'a>(p: &'a Prompt<'_>, effort: &str, max: u64) -> Body<'a> {
    let mut contents = Vec::with_capacity(p.messages.len());
    for msg in p.messages {
        let mut parts = vec![];
        if msg["role"] == "tool" {
            parts.push(Part::Generated(json!({"functionResponse":{"name":msg["name"],"response":{"result":msg["content"]}}})));
        } else {
            if msg["content"].as_str().is_some_and(|s| !s.is_empty()) {
                parts.push(Part::Text {
                    text: &msg["content"],
                    r#type: None,
                });
            }
            parts.extend(images(msg, p.model).iter().map(|img| Part::Inline {
                inline_data: InlineData {
                    mime_type: &img["mimeType"],
                    data: &img["data"],
                },
            }));
            if let Some(calls) = msg["calls"].as_array() {
                for c in calls {
                    let mut part = json!({"functionCall":{"name":c["name"],"args":c["arguments"]}});
                    if same_model(msg, p.model) && c["signature"].is_string() {
                        part["thoughtSignature"] = c["signature"].clone();
                    }
                    parts.push(Part::Generated(part));
                }
            }
        }
        let role = if msg["role"] == "assistant" {
            "model"
        } else {
            "user"
        };
        if let Some(Message::Gemini {
            role: previous,
            parts: existing,
        }) = contents.last_mut()
            && *previous == role
        {
            existing.extend(parts);
        } else if !parts.is_empty() {
            contents.push(Message::Gemini { role, parts });
        }
    }
    let mut body = json!({"contents":null,"systemInstruction":{"parts":[{"text":p.system}]},"generationConfig":{"maxOutputTokens":max}});
    if !p.tools.is_empty() {
        let defs:Vec<Value>=p.tools.iter().map(|t|json!({"name":t["name"],"description":t["description"],"parametersJsonSchema":t["parameters"]})).collect();
        let mut declarations = json!({});
        declarations["functionDeclarations"] = Value::Array(defs);
        body["tools"] = Value::Array(vec![declarations]);
    }
    if p.model.metadata["reasoning"] == true {
        body["generationConfig"]["thinkingConfig"] =
            if p.model.metadata["thinkingLevelMap"][p.level].is_string() {
                json!({"thinkingLevel":effort.to_uppercase()})
            } else {
                json!({"thinkingBudget":budget(p.level)})
            };
    }
    Body {
        fields: body,
        key: "contents",
        messages: contents,
    }
}
