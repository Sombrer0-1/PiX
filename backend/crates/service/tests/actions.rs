//! Exercise admission with a controllable agent and no HTTP stack or actual credentials.
use agent_api::{
    AgentCore, AgentEvent, AgentRequest, CancellationToken, Config, Emit, IndexedRun, Outcome,
    PreparedInput, Result,
};
use async_trait::async_trait;
use serde_json::{Value, json};
use service::Host;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use storage::{Change, WebStore};
use tokio::{sync::Notify, time::timeout};

#[derive(Default)]
struct Fake {
    listing: Option<String>,
    runs: Mutex<Vec<IndexedRun>>,
    finished: Mutex<Vec<String>>,
    late: Mutex<Option<Emit>>,
    question: Notify,
}

#[async_trait]
impl WebStore for Fake {
    async fn prepare(
        &self,
        _: &str,
        text: &str,
        _: &[String],
        _: storage::ImagePolicy,
        _: &CancellationToken,
    ) -> Result<PreparedInput> {
        Ok(PreparedInput {
            display_text: text.to_owned(),
            ..Default::default()
        })
    }
    async fn update(&self, _: Change) -> Result<Config> {
        unreachable!()
    }
    async fn cleanup(&self, _: &dyn AgentCore) -> Result<()> {
        unreachable!()
    }
}

#[async_trait]
impl AgentCore for Fake {
    fn status(&self) -> Value {
        json!({"sessionId":"s","head":self.runs.lock().unwrap().last().map(|r|r.view["id"].clone()),"modelReady":true,"thinkingLevel":"off","executionMode":"approval"})
    }
    fn usage(&self) -> Value {
        Value::Null
    }
    fn runs(&self) -> Vec<IndexedRun> {
        self.runs.lock().unwrap().clone()
    }
    async fn sessions(&self, _: Option<String>) -> Result<Value> {
        unreachable!()
    }
    async fn open(&self, _: Option<String>) -> Result<()> {
        unreachable!()
    }
    async fn rename(&self, _: String) -> Result<()> {
        unreachable!()
    }
    async fn references(&self, _: &str) -> Result<Vec<String>> {
        unreachable!()
    }
    fn models(&self) -> Vec<Value> {
        unreachable!()
    }
    fn auth_status(&self) -> Value {
        unreachable!()
    }
    fn builtin_listing_allowed(&self, provider: &str, url: &str) -> bool {
        provider == "openai" && self.listing.as_deref() == Some(url)
    }
    fn configure(&self, _: Config) -> Result<()> {
        unreachable!()
    }
    async fn set_model(&self, _: String, _: String) -> Result<()> {
        unreachable!()
    }
    async fn set_thinking(&self, _: String) -> Result<()> {
        unreachable!()
    }
    async fn execute(
        &self,
        r: AgentRequest,
        cancel: CancellationToken,
        emit: Emit,
    ) -> Result<Outcome> {
        let view = json!({"id":r.run_id,"phase":"running","text":r.input.display_text,"inputs":[],"results":[],"answer":"","startedAt":"now"});
        self.runs.lock().unwrap().push(IndexedRun {
            base: r.base,
            view: view.clone(),
        });
        *self.late.lock().unwrap() = Some(emit.clone());
        emit(AgentEvent::Accepted(view));
        emit(AgentEvent::Answer("开始".into()));
        emit(AgentEvent::Question(
            json!({"id":"q","questions":[{"id":"choice","header":"审批","question":"继续？"}]}),
        ));
        self.question.notify_one();
        cancel.cancelled().await;
        Ok(Outcome::new("completed"))
    }
    async fn finish(&self, _: &str, outcome: Outcome) -> Result<()> {
        self.runs.lock().unwrap()[0].view["phase"] = json!(outcome.phase);
        self.finished.lock().unwrap().push(outcome.phase);
        Ok(())
    }
    fn respond(&self, v: Value) -> bool {
        v["answers"]["choice"] == "是"
    }
}

#[tokio::test]
async fn single_receipt_pending_input_stop_and_late_event() {
    let engine = Arc::new(Fake::default());
    let host = Host::new(engine.clone(), engine.clone(), Config::default());
    let (_, mut frames) = host.subscribe();
    let cmd = json!({"type":"prompt","sessionId":"s","requestId":"a","message":" 你好 ","base":null,"fileIds":[]});
    let (first, second) = tokio::join!(host.command(cmd.clone()), host.command(cmd.clone()));
    assert_eq!(first.unwrap()["replayed"], false);
    assert_eq!(second.unwrap()["replayed"], true);
    assert_eq!(engine.runs().len(), 1);
    timeout(Duration::from_secs(2), engine.question.notified())
        .await
        .unwrap();
    assert_eq!(host.state().await.unwrap()["pending"]["id"], "q");
    let mut conflict = cmd.clone();
    conflict["message"] = json!("different");
    assert_eq!(
        host.command(conflict).await.unwrap_err().code,
        "ID_CONFLICT"
    );
    assert_eq!(
        host.command(json!({"type":"new_session","sessionId":"s"}))
            .await
            .unwrap_err()
            .code,
        "BUSY"
    );
    let response = json!({"type":"respond_user_input","sessionId":"s","runId":"a","response":{"id":"q","answers":{"choice":"是"}}});
    host.command(response.clone()).await.unwrap();
    assert_eq!(
        host.command(response).await.unwrap_err().code,
        "STALE_INPUT"
    );
    host.command(json!({"type":"abort","sessionId":"s","runId":"a"}))
        .await
        .unwrap();
    timeout(Duration::from_secs(2), async {
        loop {
            if frames.recv().await.unwrap()["run"]["phase"] == "cancelled" {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(engine.finished.lock().unwrap().as_slice(), ["cancelled"]);
    let snapshot = host.state().await.unwrap();
    engine.late.lock().unwrap().as_ref().unwrap()(AgentEvent::Answer("不应送达".into()));
    assert_eq!(snapshot, host.state().await.unwrap());
    host.shutdown().await;
}

#[tokio::test]
async fn malformed_fields_rejected_before_execution() {
    let engine = Arc::new(Fake::default());
    let host = Host::new(engine.clone(), engine, Config::default());
    for command in [
        json!({"type":"new_session","sessionId":"s","ipc":true}),
        json!({"type":"prompt","sessionId":"s","requestId":"a","base":null,"message":"ok","fileIds":["a","a"]}),
        json!({"type":"switch_session","sessionId":"s","targetId":"../x"}),
    ] {
        assert_eq!(host.command(command).await.unwrap_err().code, "INVALID");
    }
    assert_eq!(
        host.settings(
            json!({"type":"save_preferences","sessionId":"s","changes":{"executionMode":"other"}})
        )
        .await
        .unwrap_err()
        .code,
        "INVALID"
    );
}

#[tokio::test]
async fn model_probe_reuses_credentials_only_for_a_matching_base() {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let core = Arc::new(Fake {
        listing: Some(url.clone()),
        ..Default::default()
    });
    let host = Host::new(
        core.clone(),
        core,
        Config {
            auth: json!({"openai":{"type":"api_key","key":"fixture-key"}}),
            providers: json!({}),
            ..Config::default()
        },
    );
    let mut input = json!({"type":"fetch_provider_models","providerName":"openai","api":"openai-completions","baseUrl":format!("{url}/other")});
    assert_eq!(
        host.settings(input.clone()).await.unwrap_err().code,
        "BAD_CONFIG"
    );
    input["baseUrl"] = json!(url);
    let fixture = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.windows(4).any(|w| w == b"\r\n\r\n") {
            assert_ne!(socket.read_buf(&mut request).await.unwrap(), 0);
        }
        let request = String::from_utf8(request).unwrap().to_ascii_lowercase();
        assert!(request.contains("authorization: bearer fixture-key"));
        assert!(request.contains("/v1/models "));
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"data\":[{\"id\":\"ok\"}]}")
            .await
            .unwrap();
    });
    assert_eq!(
        host.settings(input.clone()).await.unwrap()["models"][0]["id"],
        "ok"
    );
    fixture.await.unwrap();
    input["apiKey"] = json!("!cmd");
    assert_eq!(host.settings(input).await.unwrap_err().code, "BAD_CONFIG");
}
