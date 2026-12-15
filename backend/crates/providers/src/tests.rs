use super::*;
use agent_api::Config;
use std::process::Command;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[test]
fn catalog_index_keeps_every_model_in_order_with_exact_metadata() {
    let catalog: Vec<Value> = serde_json::from_str(include_str!("models.json")).unwrap();
    let mut config = Config::default();
    for model in &catalog {
        config.auth[model["provider"].as_str().unwrap()] = json!({"key":"fixture"});
    }
    let registry = Registry::new(&config);
    assert_eq!(registry.available.len(), catalog.len());
    assert!(
        registry
            .available
            .windows(2)
            .all(|pair| { (&pair[0].provider, &pair[0].id) < (&pair[1].provider, &pair[1].id) })
    );
    for model in catalog {
        let provider = model["provider"].as_str().unwrap();
        let id = model["id"].as_str().unwrap();
        let active = registry.find(provider, id).unwrap();
        assert_eq!(active.metadata, model);
    }
}

#[test]
fn scopes_overrides_fallback_and_credentials_survive_refresh() {
    let mut config = Config {
        providers: json!({"sample":{"api":"openai-completions","baseUrl":"http://127.0.0.1:9",
            "models":[{"id":"B"},{"id":"a","cost":{"input":42}},{"id":"a","cost":{"output":12}}],
            "modelOverrides":{"B":{"api":"unsupported"},"a":{"cost":{"output":20}}}}}),
        auth: json!({"sample":{"key":"fixture"}}),
        preferences: json!({"enabledModels":["  SAMPLE/*A:HIGH "]}),
        ..Config::default()
    };
    let registry = Registry::new(&config);
    assert_eq!(registry.available.len(), 1);
    let model = registry.find("sample", "a").unwrap();
    assert_eq!(model.metadata["cost"], json!({"input":42,"output":20}));
    assert!(registry.find("sample", "A").is_none());
    let mut next = config.clone();
    next.preferences["executionMode"] = json!("approval");
    assert!(registry.matches_config(&config, &next));
    next.auth["sample"]["key"] = json!("rotated");
    assert!(!registry.matches_config(&config, &next));
    next = config.clone();
    next.providers["sample"]["apiKey"] = json!("fixture");
    assert!(!registry.matches_config(&config, &next));
    config.preferences["enabledModels"] = json!(["B"]);
    assert!(Registry::new(&config).find("sample", "a").is_some());
}

fn fixture(api: &str, address: &str) -> Arc<Model> {
    let cfg = Config {
        providers: json!({"local":{"baseUrl":address,"api":api,"apiKey":"test-only",
        "models":[{"id":"fake","reasoning":true,"thinkingLevelMap":{"off":null,"xhigh":"max"},"input":["text","image"]}]}}),
        ..Config::default()
    };
    Registry::new(&cfg).find("local", "fake").unwrap()
}

fn wire(model: &Model, messages: &[Value], level: &str) -> (reqwest::Request, Value) {
    let client = Client::new().unwrap();
    let tools = [json!({"name":"read","parameters":{"type":"object"},"description":"read a file"})];
    let messages: Vec<_> = messages.iter().cloned().map(Arc::new).collect();
    let req = request::request(
        &client.0,
        &Prompt {
            session_id: "test-session",
            model,
            system: "System",
            messages: &messages,
            tools: &tools,
            level,
        },
    )
    .unwrap()
    .build()
    .unwrap();
    let body = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
    (req, body)
}

#[test]
fn env_credentials_do_not_claim_a_stored_key() {
    if std::env::var_os("PIX_AUTH_CHILD").is_none() {
        assert!(
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "tests::env_credentials_do_not_claim_a_stored_key"
                ])
                .env("PIX_AUTH_CHILD", "1")
                .env("OPENAI_API_KEY", "synthetic-only")
                .status()
                .unwrap()
                .success()
        );
        return;
    }
    let registry = Registry::new(&Config::default());
    assert_eq!(registry.status["openai"]["configured"], false);
    assert_eq!(registry.status["openai"]["source"], "environment");
    assert!(registry.available.iter().any(|m| m.provider == "openai"));
}

#[test]
fn go_effort_override_and_model_switch_preserve_only_public_context() {
    let id = "deepseek-v4.1-flash";
    let mut cfg = Config {
        auth: json!({"opencode-go":{"type":"api_key","key":"synthetic-key"}}),
        providers: json!({"opencode-go":{"modelOverrides":{id:{"maxTokens":1200}}}}),
        ..Config::default()
    };
    let registry = Registry::new(&cfg);
    let m = registry.find("opencode-go", id).unwrap();
    assert_eq!(m.levels, vec!["off", "low", "high", "xhigh"]);
    assert_eq!(m.clamp("medium"), "high");
    assert!(!m.info().to_string().contains("synthetic-key"));
    let msg = json!({"provider":"opencode-go","model":id,"role":"assistant","reasoning":"transient","content":"text",
        "calls":[{"id":"abc","name":"read","arguments":{"path":"a.txt"}}]});
    let (req, body) = wire(&m, std::slice::from_ref(&msg), "xhigh");
    assert_eq!(
        req.url().as_str(),
        "https://opencode.ai/zen/go/v1/chat/completions"
    );
    assert_eq!(req.headers()["x-opencode-session"], "test-session");
    assert_eq!(
        req.headers()["user-agent"],
        concat!("pix-lite/", env!("CARGO_PKG_VERSION"))
    );
    assert_eq!(
        wire(&m, &[], "off").0.headers()["x-opencode-session"],
        "test-session"
    );
    assert_eq!(body["max_tokens"], 1200);
    assert_eq!(body["thinking"]["type"], "enabled");
    assert_eq!(body["reasoning_effort"], "max");
    assert_eq!(body["messages"][1]["reasoning_content"], "transient");
    assert_eq!(body["messages"][1]["tool_calls"][0]["id"], "abc");
    let other = fixture("openai-completions", "http://localhost:9");
    assert_eq!(other.clamp("off"), "minimal");
    assert!(
        !wire(&other, &[msg], "high")
            .1
            .to_string()
            .contains("transient")
    );
    cfg.providers["opencode-go"]["modelOverrides"][id]["baseUrl"] =
        json!("https://other.invalid/v1");
    assert!(Registry::new(&cfg).find("opencode-go", id).is_none());
    cfg.providers["opencode-go"]["apiKey"] = json!("explicit-different-key");
    assert!(Registry::new(&cfg).find("opencode-go", id).is_some());
}

fn frames(api: &str) -> Vec<Value> {
    match api {
        "openai-completions" => vec![
            json!({"choices":[{"delta":{"content":"你好","reasoning":"private","tool_calls":[{"index":0,"id":"call","function":{"name":"read","arguments":"{\"pa"}}]}}]}),
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\":\"file\"}"}}]},"finish_reason":"tool_calls"}]}),
            json!({"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":2}}}),
        ],
        "openai-responses" => vec![
            json!({"type":"response.output_text.delta","delta":"你好"}),
            json!({"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","call_id":"call","name":"read"}}),
            json!({"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\"path\":"}),
            json!({"type":"response.function_call_arguments.delta","output_index":1,"delta":"\"file\"}"}),
            json!({"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":1,"input_tokens_details":{"cached_tokens":2}}}}),
        ],
        "anthropic-messages" => vec![
            json!({"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":2}}}),
            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}),
            json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call","name":"read","input":{}}}),
            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"file\"}"}}),
            json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":1}}),
            json!({"type":"message_stop"}),
        ],
        _ => vec![
            json!({"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}),
            json!({"candidates":[{"content":{"parts":[{"functionCall":{"id":"call","name":"read","args":{"path":"file"}},"thoughtSignature":"sig"}]},"finishReason":"STOP"}],
                "usageMetadata":{"promptTokenCount":12,"cachedContentTokenCount":2,"candidatesTokenCount":1}}),
        ],
    }
}

#[test]
fn borrowed_deltas_match_full_decoder_for_mixed_events_and_failures() {
    for (api, mut chunks) in [
        (
            "openai-completions",
            vec![
                json!({"choices":[{"delta":{"content":"好","reasoning_content":"","reasoning":"thought"},"finish_reason":null}]}),
                json!({"choices":[{"delta":{"content":"\n\"quoted\"","reasoning_text":"more"}}]}),
                json!({"choices":[{"delta":{"content":"done"},"usage":{"prompt_tokens":42},"finish_reason":"stop"}]}),
            ],
        ),
        (
            "openai-responses",
            vec![
                json!({"type":"response.output_text.delta","delta":"hello"}),
                json!({"type":"response.output_text.delta","delta":"\nworld"}),
                json!({"type":"response.completed","response":{"usage":{"input_tokens":40}}}),
            ],
        ),
        (
            "anthropic-messages",
            vec![
                json!({"type":"content_block_delta","delta":{"text":"hi","thinking":"think","signature":"sig"}}),
                json!({"type":"content_block_delta","delta":{"text":"\nworld"}}),
                json!({"type":"message_stop","usage":{"output_tokens":42}}),
            ],
        ),
    ] {
        let model = fixture(api, "http://127.0.0.1:9");
        let mut delta = stream::Decoder::default();
        let mut full = stream::Decoder::default();
        for chunk in &chunks {
            delta
                .receive(&serde_json::to_vec(chunk).unwrap(), &model)
                .unwrap();
            full.receive(&serde_json::to_vec(&[chunk]).unwrap(), &model)
                .unwrap();
        }
        let expected = full.finish(&model).unwrap();
        let actual = delta.finish(&model).unwrap();
        assert_eq!(actual.message, expected.message);
        assert_eq!(actual.usage, expected.usage);
        assert_eq!(actual.limited, expected.limited);
        chunks[0]["error"] = json!({"message":"error"});
        let mut decoder = stream::Decoder::default();
        assert_eq!(
            decoder
                .receive(&serde_json::to_vec(&chunks[0]).unwrap(), &model)
                .unwrap_err()
                .code,
            "MODEL_ERROR"
        );
    }
}

#[test]
fn projected_history_preserves_images_tool_data_and_private_fields() {
    let history = vec![
        json!({"role":"user","content":"question","images":[{"mimeType":"image/png","data":"QQ=="}]}),
        json!({"role":"assistant","model":"fake","provider":"local","content":"text","reasoning":"thought",
            "signature":"sig","encrypted":[{"type":"reasoning","encrypted_content":"data"}],
            "calls":[{"id":"one","name":"read","arguments":{"path":"a"},"signature":"signature"}]}),
        json!({"role":"tool","id":"one","name":"read","content":"output","error":true}),
        json!({"role":"user","content":"continue"}),
    ];
    for api in [
        "openai-completions",
        "openai-responses",
        "anthropic-messages",
        "google-generative-ai",
    ] {
        let model = fixture(api, "http://127.0.0.1:9");
        let (req, body) = wire(&model, &history, "low");
        assert_eq!(
            req.body().unwrap().as_bytes().unwrap(),
            serde_json::to_vec(&body).unwrap()
        );
        match api {
            "openai-completions" => {
                assert_eq!(
                    body["messages"][1]["content"][1]["image_url"]["url"],
                    "data:image/png;base64,QQ=="
                );
                assert_eq!(body["messages"][2]["reasoning_content"], "thought");
                assert_eq!(
                    body["messages"][3],
                    json!({"role":"tool","content":"output","tool_call_id":"one"})
                );
            }
            "openai-responses" => {
                assert_eq!(
                    body["input"][0]["content"][1]["image_url"],
                    "data:image/png;base64,QQ=="
                );
                assert_eq!(body["input"][1], history[1]["encrypted"][0]);
                assert_eq!(body["input"][4]["output"], "output");
            }
            "anthropic-messages" => {
                assert_eq!(body["messages"][0]["content"][1]["source"]["data"], "QQ==");
                assert_eq!(body["messages"][1]["content"][0]["thinking"], "thought");
                assert_eq!(body["messages"][2]["content"][0]["is_error"], true);
                assert_eq!(body["messages"][2]["content"][1]["text"], "continue");
            }
            _ => {
                assert_eq!(
                    body["contents"][0]["parts"][1]["inlineData"]["mimeType"],
                    "image/png"
                );
                assert_eq!(
                    body["contents"][1]["parts"][1]["thoughtSignature"],
                    "signature"
                );
                assert_eq!(
                    body["contents"][2]["parts"][0]["functionResponse"]["response"]["result"],
                    "output"
                );
            }
        }
    }
}

#[tokio::test]
async fn protocols_stream_utf8_and_replay_structured_calls() {
    for (api, route) in [
        ("openai-completions", "/proxy/chat/completions"),
        ("openai-responses", "/proxy/responses"),
        ("anthropic-messages", "/proxy/v1/messages"),
        (
            "google-generative-ai",
            "/proxy/models/fake:streamGenerateContent?alt=sse",
        ),
    ] {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let m = fixture(
            api,
            &format!("http://{}/proxy", server.local_addr().unwrap()),
        );
        let task = tokio::spawn(async move {
            let (mut stream, _) = server.accept().await.unwrap();
            let mut buf = [0u8; 8192];
            let n = stream.read(&mut buf).await.unwrap();
            assert!(String::from_utf8_lossy(&buf[..n]).starts_with(&format!("POST {route} ")));
            let mut body = String::from(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n: keepalive\r\n\r\n",
            );
            for event in frames(api) {
                body.push_str(&format!("data: {event}\r\n\r\n"));
            }
            for part in body.as_bytes().chunks(7) {
                stream.write_all(part).await.unwrap();
            }
            stream.shutdown().await.unwrap();
        });
        let prompt = Prompt {
            session_id: "fixture",
            model: &m,
            system: "sys",
            messages: &[Arc::new(json!({"role":"user","content":"hi"}))],
            tools: &[],
            level: "low",
        };
        let mut visible = String::new();
        let reply = Client::new()
            .unwrap()
            .completion(prompt, &CancellationToken::new(), |v| {
                visible = v.to_owned()
            })
            .await
            .unwrap();
        task.await.unwrap();
        assert_eq!(visible, "你好");
        assert_eq!(reply.message["calls"][0]["arguments"]["path"], "file");
        assert_eq!(reply.usage["input"], 10);
        assert_eq!(reply.usage["output"], 1);
        assert_eq!(reply.usage["cacheRead"], 2);
        let (_, body) = wire(
            &m,
            &[
                reply.message,
                json!({"role":"tool","id":"call","name":"read","content":"test content"}),
            ],
            "high",
        );
        assert!(body.to_string().contains("test content"));
        match api {
            "openai-completions" => assert_eq!(body["messages"][1]["reasoning_content"], "private"),
            "openai-responses" => assert_eq!(body["input"][2]["call_id"], "call"),
            "anthropic-messages" => {
                assert_eq!(body["messages"][1]["content"][0]["tool_use_id"], "call")
            }
            _ => assert_eq!(body["contents"][0]["parts"][1]["thoughtSignature"], "sig"),
        }
    }
}

#[test]
fn incomplete_messages_and_bad_arguments_never_trigger_a_tool() {
    let model = fixture("openai-completions", "http://127.0.0.1:9");
    let mut decoder = stream::Decoder::default();
    let frame = frames("openai-completions").remove(0);
    decoder
        .receive(&serde_json::to_vec(&frame).unwrap(), &model)
        .unwrap();
    assert!(decoder.finish(&model).is_err());
    let mut decoder = stream::Decoder::default();
    let mut frame = frame;
    frame["choices"][0]["finish_reason"] = json!("tool_calls");
    decoder
        .receive(&serde_json::to_vec(&frame).unwrap(), &model)
        .unwrap();
    assert!(decoder.finish(&model).is_err());
}
