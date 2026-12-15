//! Exercise admission with a controllable agent and no HTTP stack or actual credentials.
use agent_api::{
    AgentCore, AgentEvent, AgentRequest, CancellationToken, Config, Emit, Fault, IndexedRun,
    Outcome, PreparedInput, Result,
};
use async_trait::async_trait;
use serde_json::{Value, json};
use service::Host;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use storage::{Change, WebStore};
use tokio::{
    sync::{Notify, broadcast::error::TryRecvError},
    time::timeout,
};

#[derive(Default)]
struct Fake {
    listing: Option<String>,
    runs: Mutex<Vec<IndexedRun>>,
    finished: Mutex<Vec<String>>,
    late: Mutex<Option<Emit>>,
    question: Notify,
    fail_save: bool,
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
        panic!("service operations must not clone the entire history")
    }
    fn with_runs(&self, visit: &mut dyn FnMut(&[IndexedRun])) {
        visit(&self.runs.lock().unwrap());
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
    fn configure(&self, _: Arc<Config>) -> Result<()> {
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
            json_len: Default::default(),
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
    async fn finish(&self, id: &str, outcome: Outcome) -> Result<()> {
        if self.fail_save {
            return Err(Fault::new("STORAGE", "fixture"));
        }
        let mut runs = self.runs.lock().unwrap();
        let run = runs.iter_mut().find(|r| r.view["id"] == id).unwrap();
        run.view["phase"] = json!(outcome.phase);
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
    assert_eq!(engine.runs.lock().unwrap().len(), 1);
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
            let frame: Value = serde_json::from_slice(&frames.recv().await.unwrap()).unwrap();
            if frame["run"]["phase"] == "cancelled" {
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

fn completed(id: &str) -> IndexedRun {
    IndexedRun {
        base: None,
        view: json!({"id":id,"phase":"completed","text":"ok","answer":"","inputs":[],"results":[]}),
        json_len: Default::default(),
    }
}

#[tokio::test]
async fn history_cursor_download_and_replay_use_the_borrowed_index() {
    let mut rows: Vec<_> = (0..43).map(|i| completed(&i.to_string())).collect();
    rows[0].view["inputs"] = json!([{"id":"file","name":"first.txt"}]);
    rows[1].view["results"] = json!([{"id":"file","name":"second.txt"}]);
    let engine = Arc::new(Fake {
        runs: Mutex::new(rows),
        ..Default::default()
    });
    let host = Host::new(engine.clone(), engine.clone(), Config::default());
    let state = host.state().await.unwrap();
    assert_eq!(state["before"], "23");
    assert_eq!(state["runs"][0]["id"], "23");
    assert_eq!(state["runs"][19]["id"], "42");
    let page = host.history("s", "23").await.unwrap();
    assert_eq!(page["before"], "3");
    assert_eq!(page["runs"][19]["id"], "22");
    let oldest = host.history("s", "3").await.unwrap();
    assert!(oldest["before"].is_null());
    assert_eq!(oldest["runs"].as_array().unwrap().len(), 3);
    assert_eq!(
        host.history("s", "0").await.unwrap(),
        json!({"runs":[],"before":null})
    );
    assert_eq!(
        host.history("s", "gone").await.unwrap_err().code,
        "STALE_HEAD"
    );
    assert_eq!(
        host.history("other", "23").await.unwrap_err().code,
        "STALE_SESSION"
    );
    assert_eq!(
        host.download_ref("s", "file").await.unwrap()["name"],
        "second.txt"
    );
    assert_eq!(
        host.download_ref("other", "file").await.unwrap_err().code,
        "NOT_FOUND"
    );
    let replay = json!({"type":"prompt","sessionId":"s","requestId":"0","message":"ok","base":null,"fileIds":["file"]});
    assert_eq!(host.command(replay).await.unwrap()["replayed"], true);
    let stop = json!({"type":"abort","sessionId":"s","runId":"1"});
    assert_eq!(host.command(stop).await.unwrap()["phase"], "completed");
    assert_eq!(host.state().await.unwrap(), state);
    assert!(
        engine
            .runs
            .lock()
            .unwrap()
            .iter()
            .all(|r| r.json_len.get().is_some())
    );
}

#[tokio::test]
async fn history_budget_includes_json_escapes_and_never_hides_the_last_run() {
    let first = completed("old");
    let mut latest = completed("new");
    latest.view["phase"] = json!("running");
    let overhead = serde_json::to_vec(&[&first.view, &latest.view])
        .unwrap()
        .len();
    // A NUL takes six bytes in JSON. Fit exactly, then change the live answer by one byte.
    let available = 524288 - overhead;
    latest.view["answer"] = Value::String("\0".repeat(available / 6) + &"x".repeat(available % 6));
    let engine = Arc::new(Fake {
        runs: Mutex::new(vec![first, latest]),
        ..Default::default()
    });
    let host = Host::new(engine.clone(), engine.clone(), Config::default());
    let state = host.state().await.unwrap();
    assert_eq!(state["runs"].as_array().unwrap().len(), 2);
    assert_eq!(serde_json::to_vec(&state["runs"]).unwrap().len(), 524288);
    {
        let mut rows = engine.runs.lock().unwrap();
        assert!(rows[0].json_len.get().is_some());
        assert!(rows[1].json_len.get().is_none());
        let Value::String(text) = &mut rows[1].view["answer"] else {
            unreachable!()
        };
        text.push('x');
    }
    let state = host.state().await.unwrap();
    assert_eq!(state["runs"].as_array().unwrap().len(), 1);
    assert_eq!(state["before"], "new");
    engine.runs.lock().unwrap()[1].view["answer"] = Value::String("\0".repeat(131072));
    let state = host.state().await.unwrap();
    assert_eq!(state["runs"][0]["id"], "new");
    assert!(serde_json::to_vec(&state["runs"]).unwrap().len() > 524288);
    assert_eq!(
        host.history("s", "new").await.unwrap()["runs"][0]["id"],
        "old"
    );
}

#[tokio::test]
async fn late_subscribers_share_frames_and_slow_receivers_still_lag() {
    let engine = Arc::new(Fake {
        fail_save: true,
        ..Default::default()
    });
    let host = Host::new(engine.clone(), engine.clone(), Config::default());
    let cmd = json!({"type":"prompt","sessionId":"s","requestId":"a","message":"ok","base":null,"fileIds":[]});
    host.command(cmd).await.unwrap();
    timeout(Duration::from_secs(2), engine.question.notified())
        .await
        .unwrap();
    let state = host.state().await.unwrap();
    assert_eq!(state["seq"], 3);
    assert_eq!(state["runs"][0]["phase"], "waiting_input");
    let same = json!({"type":"switch_session","sessionId":"s","targetId":"s"});
    assert_eq!(host.command(same).await.unwrap(), state);
    let (ready, mut fast) = host.subscribe();
    let (_, mut slow) = host.subscribe();
    assert_eq!(ready["seq"], state["seq"]);
    assert_eq!(ready["bootId"], state["bootId"]);
    let emit = engine.late.lock().unwrap().clone().unwrap();
    emit(AgentEvent::Answer("文本\n\"".into()));
    let a = fast.try_recv().unwrap();
    let b = slow.try_recv().unwrap();
    assert_eq!(a.as_ptr(), b.as_ptr());
    let frame: Value = serde_json::from_slice(&a).unwrap();
    assert_eq!(frame["seq"], 4);
    assert_eq!(frame["bootId"], ready["bootId"]);
    assert_eq!(frame["run"]["answer"], "文本\n\"");
    assert_eq!(frame["pending"], state["pending"]);
    for i in 0..9 {
        emit(AgentEvent::Answer(i.to_string()));
        let frame: Value = serde_json::from_slice(&fast.try_recv().unwrap()).unwrap();
        assert_eq!(frame["seq"], i + 5);
    }
    assert!(matches!(slow.try_recv(), Err(TryRecvError::Lagged(1))));
    let abort = json!({"type":"abort","sessionId":"s","runId":"a"});
    host.command(abort).await.unwrap();
    let stopping: Value = serde_json::from_slice(&fast.try_recv().unwrap()).unwrap();
    assert_eq!(stopping["run"]["phase"], "stopping");
    assert!(stopping["pending"].is_null());
    let final_frame = timeout(Duration::from_secs(2), fast.recv())
        .await
        .unwrap()
        .unwrap();
    let done: Value = serde_json::from_slice(&final_frame).unwrap();
    assert_eq!(done["seq"], 15);
    assert_eq!(done["run"]["phase"], "failed");
    assert_eq!(done["run"]["failure"]["code"], "STORAGE");
    assert!(done["run"].get("activity").is_none());
    assert!(chrono::DateTime::parse_from_rfc3339(done["run"]["endedAt"].as_str().unwrap()).is_ok());
    assert_eq!(host.state().await.unwrap()["runs"][0], done["run"]);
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
