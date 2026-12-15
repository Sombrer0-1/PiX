use agent_api::*;
use agent_core::create;
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[derive(Default)]
struct Memory {
    rows: Mutex<BTreeMap<String, Vec<Value>>>,
    fail: AtomicBool,
    loads: AtomicUsize,
    identity: AtomicU64,
}
#[async_trait]
impl Storage for Memory {
    async fn list(&self) -> Result<Vec<SessionFile>> {
        Ok(self
            .rows
            .lock()
            .unwrap()
            .iter()
            .map(|(id, entries)| SessionFile {
                id: id.clone(),
                revision: Some(SessionRevision {
                    modified: std::time::UNIX_EPOCH,
                    len: entries.len() as u64,
                    identity: [self.identity.load(Ordering::Relaxed), 0, 0, 0],
                }),
            })
            .collect())
    }
    async fn load(&self, id: &str) -> Result<Vec<Value>> {
        self.loads.fetch_add(1, Ordering::Relaxed);
        self.rows
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| Fault::new("NOT_FOUND", "missing"))
    }
    async fn append(&self, id: &str, entry: Value) -> Result<Value> {
        if self.fail.load(Ordering::Relaxed) {
            return Err(Fault::new("STORAGE", "write failed"));
        }
        self.rows
            .lock()
            .unwrap()
            .entry(id.into())
            .or_default()
            .push(entry.clone());
        Ok(entry)
    }
    async fn publish(&self, _: &str, _: &Path, _: CancellationToken) -> Result<Value> {
        Ok(json!({"name":"test.txt","kind":"text","id":"result","size":42,"source":"result"}))
    }
}

#[tokio::test]
async fn listing_caches_only_valid_revisions_and_never_replaces_open_or_reference_checks() {
    let store = Arc::new(Memory::default());
    let core = create(
        Config {
            mock: true,
            ..Default::default()
        },
        store.clone(),
    )
    .await
    .unwrap();
    let records = vec![
        json!({"type":"start","at":"1","v":1,"sessionId":"s","level":"off",
            "run":{"id":"r","text":"title","phase":"running","inputs":[{"id":"input"}],"results":[]},
            "message":{"role":"user","content":"request"}}),
        json!({"type":"message","at":"2","message":{"role":"assistant","calls":[{"id":"c"}]},"answer":"A"}),
        json!({"type":"message","at":"3","file":{"id":"result"},"message":{"role":"tool","id":"c","content":"attachment"}}),
        json!({"type":"end","id":"r","at":"4","outcome":{"phase":"completed"}}),
    ];
    store.rows.lock().unwrap().insert("s".into(), records);
    let first = core.sessions(None).await.unwrap();
    assert_eq!(
        first["sessions"][0],
        json!({"id":"s","title":"title","created":"1","modified":"4"})
    );
    assert_eq!(core.sessions(None).await.unwrap(), first);
    assert_eq!(store.loads.load(Ordering::Relaxed), 1);
    assert_eq!(core.references("s").await.unwrap(), ["input", "result"]);
    assert_eq!(store.loads.load(Ordering::Relaxed), 2);
    store
        .append("s", json!({"type":"rename","at":"5","name":"new"}))
        .await
        .unwrap();
    assert_eq!(
        core.sessions(None).await.unwrap()["sessions"][0]["title"],
        "new"
    );
    assert_eq!(store.loads.load(Ordering::Relaxed), 3);
    store.rows.lock().unwrap().get_mut("s").unwrap()[4]["name"] = json!("alt");
    store.identity.fetch_add(1, Ordering::Relaxed);
    assert_eq!(
        core.sessions(None).await.unwrap()["sessions"][0]["title"],
        "alt"
    );
    assert_eq!(store.loads.load(Ordering::Relaxed), 4);
    core.open(Some("s".into())).await.unwrap();
    assert_eq!(store.loads.load(Ordering::Relaxed), 5);
    core.with_runs(&mut |runs| {
        assert_eq!(runs[0].view["answer"], "A");
        assert_eq!(runs[0].view["results"][0]["id"], "result");
        runs[0].json_len.set(42).unwrap();
    });
    core.with_runs(&mut |runs| assert_eq!(runs[0].json_len.get(), Some(&42)));
    core.open(None).await.unwrap();
    store
        .append(
            "s",
            json!({"type":"message","at":"6","message":{"role":"tool"}}),
        )
        .await
        .unwrap();
    assert_eq!(core.sessions(None).await.unwrap()["sessions"], json!([]));
    assert_eq!(core.references("s").await.unwrap_err().code, "STORAGE");
    assert_eq!(
        core.open(Some("s".into())).await.unwrap_err().code,
        "STORAGE"
    );
    // The same listed revision must be retried after an unsuccessful scan.
    store.rows.lock().unwrap().get_mut("s").unwrap()[5] =
        json!({"type":"rename","at":"6","name":"fixed"});
    assert_eq!(
        core.sessions(None).await.unwrap()["sessions"][0]["title"],
        "fixed"
    );
}

fn input(core: &dyn AgentCore, id: &str) -> AgentRequest {
    let session = core.status();
    AgentRequest {
        session_id: session["sessionId"].as_str().unwrap().into(),
        run_id: id.into(),
        base: session["head"].as_str().map(str::to_owned),
        input: PreparedInput {
            text: format!("echo {id}"),
            display_text: id.into(),
            ..Default::default()
        },
    }
}

#[tokio::test]
async fn listing_requires_the_builtin_provider_and_original_base_url() {
    let cfg = Config {
        auth: json!({"openai":{"type":"api_key","key":"fixture"}}),
        providers: json!({"openai":{"baseUrl":"https://relay.invalid/v1"}}),
        ..Config::default()
    };
    let core = create(cfg, Arc::new(Memory::default())).await.unwrap();
    assert!(core.builtin_listing_allowed("openai", "https://api.openai.com/v1"));
    assert!(core.builtin_listing_allowed("openai", "https://api.openai.com/v1/"));
    assert!(!core.builtin_listing_allowed("openai", "https://relay.invalid/v1"));
    assert!(!core.builtin_listing_allowed("openai", "https://api.openai.com/v1/alternate"));
    assert!(!core.builtin_listing_allowed("anthropic", "https://api.anthropic.com"));
    assert!(!core.builtin_listing_allowed("other", "https://api.openai.com/v1"));
}

#[tokio::test]
async fn durable_admission_interrupted_recovery_and_idempotent_finish() {
    let store = Arc::new(Memory::default());
    let cfg = Config {
        mock: true,
        preferences: json!({"defaultAcp":true}),
        ..Config::default()
    };
    let core = create(cfg.clone(), store.clone()).await.unwrap();
    assert_eq!(core.status()["acp"]["enabled"], true);
    let id = core.status()["sessionId"].as_str().unwrap().to_owned();
    let cancel = CancellationToken::new();
    cancel.cancel();
    assert!(
        core.execute(
            input(&*core, "first"),
            cancel,
            Arc::new(|_| panic!("pre-cancelled"))
        )
        .await
        .is_err()
    );
    store.fail.store(true, Ordering::Relaxed);
    assert!(
        core.execute(
            input(&*core, "first"),
            CancellationToken::new(),
            Arc::new(|_| panic!("not saved"))
        )
        .await
        .is_err()
    );
    assert!(core.status()["head"].is_null());
    store.fail.store(false, Ordering::Relaxed);
    let snapshots = core.clone();
    let persisted = store.clone();
    let first = core
        .execute(
            input(&*core, "first"),
            CancellationToken::new(),
            Arc::new(move |e| {
                if let AgentEvent::Accepted(view) = e {
                    assert_eq!(snapshots.status()["head"], "first");
                    assert_eq!(
                        persisted.rows.lock().unwrap().values().next().unwrap()[0]["run"],
                        view
                    );
                }
            }),
        )
        .await
        .unwrap();
    assert_eq!(first.phase, "completed");
    assert_eq!(core.open(None).await.unwrap_err().code, "BUSY");
    core.finish("first", first.clone()).await.unwrap();
    core.finish("first", first).await.unwrap();
    core.rename("测试记录".into()).await.unwrap();
    assert_eq!(
        core.sessions(None).await.unwrap()["sessions"][0]["title"],
        "测试记录"
    );
    let _ = core
        .execute(
            input(&*core, "second"),
            CancellationToken::new(),
            Arc::new(|_| {}),
        )
        .await
        .unwrap();
    drop(core);
    let core = create(cfg, store.clone()).await.unwrap();
    assert_eq!(core.status()["sessionId"], id);
    assert_eq!(core.status()["head"], "second");
    assert_eq!(core.runs()[0].view["phase"], "completed");
    assert_eq!(core.runs()[1].view["phase"], "interrupted");
    assert_eq!(core.runs()[1].base.as_deref(), Some("first"));
    assert_eq!(
        store.rows.lock().unwrap()[&id]
            .iter()
            .filter(|e| e["type"] == "end")
            .count(),
        2
    );
    core.open(None).await.unwrap();
    assert!(core.status()["head"].is_null());
    let current = core.status();
    assert!(core.open(Some("broken".into())).await.is_err());
    assert_eq!(current, core.status());
    core.open(Some(id)).await.unwrap();
    assert_eq!(core.runs().len(), 2);
}

async fn request(server: &TcpListener, body: &str, status: u16) -> Value {
    let (mut stream, _) = server.accept().await.unwrap();
    let mut request = vec![];
    let mut buf = [0; 8192];
    let parsed = loop {
        let n = stream.read(&mut buf).await.unwrap();
        assert!(n > 0);
        request.extend_from_slice(&buf[..n]);
        if let Some(index) = request.windows(4).position(|w| w == b"\r\n\r\n")
            && let Ok(value) = serde_json::from_slice(&request[index + 4..])
        {
            break value;
        }
    };
    let response = format!(
        "HTTP/1.1 {status} response\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{body}"
    );
    stream.write_all(response.as_bytes()).await.unwrap();
    stream.shutdown().await.unwrap();
    parsed
}

#[tokio::test]
async fn failed_terminal_write_recovers_before_next_admission() {
    let store = Arc::new(Memory::default());
    let cfg = Config {
        mock: true,
        ..Config::default()
    };
    let core = create(cfg.clone(), store.clone()).await.unwrap();
    let first = core
        .execute(
            input(&*core, "one"),
            CancellationToken::new(),
            Arc::new(|_| {}),
        )
        .await
        .unwrap();
    store.fail.store(true, Ordering::Relaxed);
    assert_eq!(core.finish("one", first).await.unwrap_err().code, "STORAGE");
    assert_eq!(core.runs()[0].view["phase"], "failed");
    store.fail.store(false, Ordering::Relaxed);
    let next = core
        .execute(
            input(&*core, "two"),
            CancellationToken::new(),
            Arc::new(|_| {}),
        )
        .await
        .unwrap();
    core.finish("two", next).await.unwrap();
    drop(core);
    let restored = create(cfg, store).await.unwrap();
    assert_eq!(restored.runs()[0].view["failure"]["code"], "STORAGE");
    assert_eq!(restored.runs()[1].view["phase"], "completed");
}

fn sse(delta: Value, reason: &str) -> String {
    let chunk = json!({"choices":[{"delta":delta,"finish_reason":reason}],"usage":{"prompt_tokens":9,"completion_tokens":2}});
    format!("data: {chunk}\n\ndata: [DONE]\n\n")
}

#[tokio::test]
async fn retry_then_sequential_tools_replies_and_model_change_in_place() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cfg = Config {
        preferences: json!({"defaultModel":"a","defaultProvider":"test","defaultThinkingLevel":"low"}),
        providers: json!({"test":{"api":"openai-completions","apiKey":"fixture","baseUrl":format!("http://{}",server.local_addr().unwrap()),
            "models":[{"id":"a"},{"id":"b","reasoning":true,"contextWindow":32000,"compat":{"thinkingFormat":"deepseek"}}]}}),
        ..Config::default()
    };
    let server_task = tokio::spawn(async move {
        let failed = request(&server, "", 503).await;
        let questions = json!({"questions":[{"id":"q","header":"颜色","question":"哪种颜色？"}]});
        let delta = json!({"tool_calls":[
            {"index":0,"id":"question","function":{"name":"request_user_input","arguments":questions.to_string()}},
            {"index":1,"id":"delivery","function":{"name":"publish_file","arguments":"{\"path\":\"test.txt\"}"}}
        ]});
        let first = request(&server, &sse(delta, "tool_calls"), 200).await;
        assert_eq!(first, failed);
        let second = request(&server, &sse(json!({"content":"完成"}), "stop"), 200).await;
        let next = request(&server, &sse(json!({"content":"继续"}), "stop"), 200).await;
        assert_eq!(second["messages"][3]["tool_call_id"], "question");
        assert!(
            second["messages"][3]["content"]
                .as_str()
                .unwrap()
                .contains("blue")
        );
        assert_eq!(second["messages"][4]["tool_call_id"], "delivery");
        assert_eq!(next["model"], "b");
        assert_eq!(next["reasoning_effort"], "high");
        assert_eq!(next["messages"][5]["content"], "完成");
        assert_eq!(next["messages"][5]["reasoning_content"], "");
    });
    let store = Arc::new(Memory::default());
    let core = create(cfg.clone(), store.clone()).await.unwrap();
    let id = core.status()["sessionId"].as_str().unwrap().to_owned();
    let responder = core.clone();
    let events = Arc::new(Mutex::new(vec![]));
    let sink = events.clone();
    let observer: Emit = Arc::new(move |event| {
        if let AgentEvent::Question(q) = &event {
            assert!(responder.respond(json!({"id":q["id"],"answers":{"q":"blue"}})));
        }
        sink.lock().unwrap().push(event);
    });
    let mut job = input(&*core, "one");
    job.input
        .inputs
        .push(json!({"name":"original","id":"initial","source":"upload","size":1,"kind":"text"}));
    let first = core
        .execute(job, CancellationToken::new(), observer)
        .await
        .unwrap();
    assert_eq!(first.phase, "completed");
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e,AgentEvent::Phase(p) if p=="retrying"))
    );
    core.finish("one", first).await.unwrap();
    core.set_model("test".into(), "b".into()).await.unwrap();
    core.set_thinking("high".into()).await.unwrap();
    assert_eq!(core.status()["sessionId"], id);
    assert_eq!(core.status()["head"], "one");
    assert_eq!(core.usage()["contextUsage"]["contextWindow"], 32000);
    assert_eq!(core.references(&id).await.unwrap(), ["initial", "result"]);
    let next = core
        .execute(
            input(&*core, "two"),
            CancellationToken::new(),
            Arc::new(|_| {}),
        )
        .await
        .unwrap();
    assert_eq!(next.phase, "completed");
    core.finish("two", next).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), server_task)
        .await
        .unwrap()
        .unwrap();
    drop(core);
    let core = create(cfg, store).await.unwrap();
    assert_eq!(core.status()["model"]["id"], "b");
    assert_eq!(core.status()["thinkingLevel"], "high");
    assert_eq!(core.runs()[1].view["answer"], "继续");
    assert_eq!(core.usage()["tokens"]["total"], 33);
    core.open(None).await.unwrap();
    assert_eq!(core.references(&id).await.unwrap(), ["initial", "result"]);
}

#[tokio::test]
async fn image_assist_and_compaction_are_not_part_of_user_visible_history() {
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cfg = Config {
        preferences: json!({"defaultModel":"plain","defaultProvider":"test","defaultAcp":true,
            "takeHerEyes":{"enabled":true,"provider":"test","modelId":"vision"}}),
        providers: json!({"test":{"api":"openai-completions","apiKey":"fixture","baseUrl":format!("http://{}",server.local_addr().unwrap()),
            "models":[{"id":"plain","contextWindow":160},{"id":"vision","input":["text","image"]}]}}),
        ..Config::default()
    };
    let server_task = tokio::spawn(async move {
        let eye = request(&server, &sse(json!({"content":"图上有树"}), "stop"), 200).await;
        let first = request(
            &server,
            &sse(
                json!({"content":"首轮回答","reasoning_content":"do-not-summarize"}),
                "stop",
            ),
            200,
        )
        .await;
        let summary = request(&server, &sse(json!({"content":"树木"}), "stop"), 200).await;
        let next = request(&server, &sse(json!({"content":"后续回答"}), "stop"), 200).await;
        assert_eq!(eye["model"], "vision");
        assert!(eye.to_string().contains("image/png;base64,ZmFrZQ=="));
        assert!(!first.to_string().contains("ZmFrZQ=="));
        assert!(first.to_string().contains("图上有树"));
        assert!(!summary.to_string().contains("do-not-summarize"));
        assert!(summary.to_string().contains("首轮回答"));
        assert!(next.to_string().contains("树木"));
        assert!(!next.to_string().contains("首轮回答"));
    });
    let store = Arc::new(Memory::default());
    let core = create(cfg.clone(), store.clone()).await.unwrap();
    let mut job = input(&*core, "first");
    job.input.text = "photo ".repeat(100);
    job.input
        .images
        .push(json!({"data":"ZmFrZQ==","mimeType":"image/png"}));
    let first = core
        .execute(job, CancellationToken::new(), Arc::new(|_| {}))
        .await
        .unwrap();
    assert_eq!(first.phase, "completed");
    core.finish("first", first).await.unwrap();
    let second = core
        .execute(
            input(&*core, "second"),
            CancellationToken::new(),
            Arc::new(|_| {}),
        )
        .await
        .unwrap();
    assert_eq!(second.phase, "completed");
    core.finish("second", second).await.unwrap();
    server_task.await.unwrap();
    drop(core);
    let core = create(cfg, store).await.unwrap();
    let runs = core.runs();
    assert_eq!(runs[0].view["text"], "first");
    assert_eq!(runs[0].view["answer"], "首轮回答");
    assert_eq!(runs[1].view["answer"], "后续回答");
    assert_eq!(core.usage()["tokens"]["total"], 44);
}
