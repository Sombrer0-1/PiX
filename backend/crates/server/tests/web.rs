//! Black-box tests. Launch the production executable against a private directory,
//! random loopback ports and an SSE fixture. No inherited API credentials.
use std::collections::VecDeque;
use std::fs;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::{
    Json, Router,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::StreamExt;
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};
use tokio::{
    net::TcpListener,
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};
use uuid::Uuid;

struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

struct Server {
    process: Process,
    dir: TempDir,
    client: Client,
    url: String,
    cookie: String,
    session: String,
    model_url: String,
    responses: Arc<Mutex<VecDeque<Value>>>,
    calls: Arc<Mutex<Vec<Value>>>,
    upstream: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.upstream.abort()
    }
}

fn tool(name: &str, args: Value) -> Value {
    json!({"tool_calls":[{"index":0,"type":"function","id":Uuid::new_v4().to_string(),"function":{"name":name,"arguments":args.to_string()}}]})
}

fn answer(text: &str) -> Value {
    json!({"content":text})
}

fn start(dir: &Path, port: u16, url: &str, token: &str) -> Process {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_pix-backend"));
    cmd.env_clear();
    for name in [
        "PATH",
        "SystemRoot",
        "COMSPEC",
        "PATHEXT",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
        "VIRTUAL_ENV",
    ] {
        if let Some(value) = std::env::var_os(name) {
            cmd.env(name, value);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let child = cmd
        .env("PIX_ORIGIN", url)
        .env("PIX_PORT", port.to_string())
        .env("PIX_WEB_TOKEN", token)
        .env("PIX_WORKDIR", dir.join("work"))
        .env("PI_CODING_AGENT_DIR", dir.join("profile"))
        .env("HOME", dir)
        .env("USERPROFILE", dir)
        .env("APPDATA", dir)
        .env("XDG_CONFIG_HOME", dir)
        .env("PIX_RENDERER_DIR", dir.join("ui"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    Process(child)
}

impl Server {
    async fn launch() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let model_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let responses = Arc::new(Mutex::new(VecDeque::<Value>::new()));
        let calls = Arc::new(Mutex::new(Vec::<Value>::new()));
        let pending = responses.clone();
        let captured = calls.clone();
        let upstream = tokio::spawn(async move {
            let app=Router::new()
                .route("/v1/models",get(||async{Json(json!({"data":[{"id":"first"},{"id":"first"},{"id":"second"}]}))}))
                .route("/v1/chat/completions",post(move|Json(input):Json<Value>|async move{
                    captured.lock().unwrap().push(input);
                    let delta=pending.lock().unwrap().pop_front().unwrap_or_else(||answer("完成"));
                    let stop=if delta.get("tool_calls").is_some(){"tool_calls"}else{"stop"};
                    let data=json!({"choices":[{"index":0,"delta":delta,"finish_reason":stop}],"usage":{"completion_tokens":4,"prompt_tokens":16}});
                    ([("content-type","text/event-stream")],format!("data: {data}\n\ndata: [DONE]\n\n"))
                }));
            axum::serve(listener, app).await.unwrap();
        });
        let dir = tempdir().unwrap();
        for folder in [
            "profile/web-files",
            "profile/web-sessions",
            "work",
            "ui",
            "pix",
        ] {
            fs::create_dir_all(dir.path().join(folder)).unwrap();
        }
        fs::write(dir.path().join("ui/index.html"), "PiX").unwrap();
        fs::write(
            dir.path().join("profile/web-sessions/old.jsonl"),
            "untouched",
        )
        .unwrap();
        fs::write(dir.path().join("profile/web-files/old.txt"), "untouched").unwrap();
        fs::write(dir.path().join("profile/models.json"),json!({
            "keep":"old","providers":{
                "local":{"baseUrl":model_url,"api":"openai-completions","apiKey":"fixture-key","headers":{"x-test":"hidden-header"},"extra":123,
                    "models":[{"id":"first","reasoning":false},{"id":"second","reasoning":true,"contextWindow":64000}]},
                "legacy":{"api":"mistral-conversations","apiKey":"legacy-private","models":[{"id":"legacy"}]}
            }
        }).to_string()).unwrap();
        fs::write(
            dir.path().join("profile/settings.json"),
            json!({"execution":{"mode":"approval","extra":1},"unknown":2}).to_string(),
        )
        .unwrap();
        fs::write(
            dir.path().join("pix/pix-settings.json"),
            json!({"defaultProvider":"local","defaultModel":"first","other":17}).to_string(),
        )
        .unwrap();
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(8))
            .build()
            .unwrap();
        let port = TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let url = format!("http://127.0.0.1:{port}");
        let token = URL_SAFE_NO_PAD.encode([10u8; 32]);
        let process = start(dir.path(), port, &url, &token);
        let mut server = Self {
            process,
            dir,
            client,
            url,
            cookie: String::new(),
            session: String::new(),
            model_url,
            responses,
            calls,
            upstream,
        };
        server.login(&token).await;
        server
    }

    async fn login(&mut self, token: &str) {
        timeout(Duration::from_secs(20), async {
            loop {
                assert!(
                    self.process.0.try_wait().unwrap().is_none(),
                    "backend stopped before login"
                );
                if let Ok(res) = self
                    .client
                    .get(format!("{}/api/health", self.url))
                    .send()
                    .await
                {
                    assert_eq!(res.headers()["cache-control"], "no-store");
                    assert_eq!(res.json::<Value>().await.unwrap(), json!({"ok":true}));
                    break;
                }
                sleep(Duration::from_millis(40)).await;
            }
        })
        .await
        .unwrap();
        let res = self
            .client
            .post(format!("{}/api/login", self.url))
            .header("origin", &self.url)
            .json(&json!({"token":token}))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 200);
        let cookie = res.headers()["set-cookie"].to_str().unwrap();
        assert!(
            cookie.contains("HttpOnly")
                && cookie.contains("SameSite=Strict")
                && cookie.contains("Max-Age=604800")
        );
        self.cookie = cookie.split(';').next().unwrap().into();
        self.session = self.state().await["session"]["sessionId"]
            .as_str()
            .unwrap()
            .into();
    }

    async fn restart(&mut self) {
        self.process.0.kill().unwrap();
        self.process.0.wait().unwrap();
        let port = TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        self.url = format!("http://127.0.0.1:{port}");
        let token = URL_SAFE_NO_PAD.encode([11u8; 32]);
        self.process = start(self.dir.path(), port, &self.url, &token);
        self.login(&token).await;
    }

    fn post(&self, path: &str) -> RequestBuilder {
        self.client
            .post(format!("{}{}", self.url, path))
            .header("cookie", &self.cookie)
            .header("origin", &self.url)
    }
    fn get(&self, path: &str) -> RequestBuilder {
        self.client
            .get(format!("{}{}", self.url, path))
            .header("cookie", &self.cookie)
    }
    async fn api(&self, path: &str, cmd: Value, status: u16) -> Value {
        let res = self.post(path).json(&cmd).send().await.unwrap();
        let code = res.status();
        if code == 413 {
            assert_eq!(res.headers()["connection"], "close");
        }
        let body: Value = res.json().await.unwrap();
        assert_eq!(code, status, "{path}: {body}");
        if status < 400 {
            body["data"].clone()
        } else {
            body["code"].clone()
        }
    }
    async fn settings(&self, cmd: Value) -> Value {
        self.api("/api/settings", cmd, 200).await
    }
    async fn state(&self) -> Value {
        self.get("/api/state")
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["data"]
            .clone()
    }
    async fn wait(&self, id: &str, phase: &str) -> Value {
        timeout(Duration::from_secs(30), async {
            loop {
                let state = self.state().await;
                let run = state["runs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|r| r["id"] == id)
                    .unwrap();
                if run["phase"] == phase {
                    return state;
                }
                assert!(
                    !matches!(
                        run["phase"].as_str(),
                        Some("failed" | "interrupted" | "completed" | "cancelled")
                    ),
                    "{state}"
                );
                sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap()
    }
    fn queue(&self, messages: Vec<Value>) {
        self.responses.lock().unwrap().extend(messages);
    }
    fn prompt(&self, id: &str, base: Option<&str>, files: Vec<&str>) -> Value {
        json!({"type":"prompt","sessionId":self.session,"requestId":id,"base":base,"message":"测试","fileIds":files})
    }
    async fn upload(&self, name: &str, bytes: Vec<u8>) -> Value {
        let response = self
            .post(&format!("/api/files?sessionId={}", self.session))
            .header("x-pix-name", name)
            .header("content-type", "application/octet-stream")
            .body(bytes)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 201);
        response.json::<Value>().await.unwrap()["data"].clone()
    }
    fn path(&self, name: &str) -> std::path::PathBuf {
        self.dir.path().join(name)
    }
}

#[tokio::test]
async fn auth_origin_limits_and_socket_revocation() {
    let s = Server::launch().await;
    assert_eq!(
        s.client
            .get(format!("{}/api/state", s.url))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        s.get("/api/health")
            .header("host", "wrong.example")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        s.get("/api/state")
            .header("origin", "http://wrong.example")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        s.get("/settings")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "PiX"
    );
    assert_eq!(
        s.get("/%2e%2e%2fprofile%2fauth.json")
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        s.api(
            "/api/command",
            json!({"type":"new_session","sessionId":s.session,"unexpected":1}),
            400
        )
        .await,
        "INVALID"
    );
    assert_eq!(
        s.api("/api/command", json!({"pad":"x".repeat(65536)}), 413)
            .await,
        "TOO_LARGE"
    );
    assert_eq!(s.api("/api/state", json!({}), 405).await, "METHOD");
    assert_eq!(s.api("/api/ipc", json!({}), 404).await, "NOT_FOUND");
    let mut req = format!("{}/ws", s.url.replace("http://", "ws://"))
        .into_client_request()
        .unwrap();
    req.headers_mut().insert("origin", s.url.parse().unwrap());
    req.headers_mut()
        .insert("cookie", s.cookie.parse().unwrap());
    let (mut ws, _) = connect_async(req.clone()).await.unwrap();
    let (mut other, _) = connect_async(req).await.unwrap();
    let ready: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(ready["type"], "ready");
    let joined: Value =
        serde_json::from_str(other.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(joined, ready);
    let mut seq = ready["seq"].as_u64().unwrap();
    s.queue(vec![answer("两行\n带引号\"")]);
    s.api("/api/command", s.prompt("stream", None, vec![]), 202)
        .await;
    timeout(Duration::from_secs(8), async {
        loop {
            let frame = ws.next().await.unwrap().unwrap();
            assert!(matches!(frame, Message::Text(_)));
            assert_eq!(frame, other.next().await.unwrap().unwrap());
            let event: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            seq += 1;
            assert_eq!(event["type"], "run");
            assert_eq!(event["bootId"], ready["bootId"]);
            assert_eq!(event["sessionId"], s.session);
            assert_eq!(event["seq"], seq);
            if event["run"]["phase"] == "completed" {
                assert_eq!(event["run"]["answer"], "两行\n带引号\"");
                assert!(event["usage"].is_object());
                break;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(s.state().await["seq"], seq);
    s.api("/api/logout", json!({}), 200).await;
    let close = timeout(Duration::from_secs(2), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(close,Message::Close(Some(frame)) if u16::from(frame.code)==4401));
    s.api("/api/logout", json!({}), 200).await;
    assert_eq!(s.get("/api/state").send().await.unwrap().status(), 401);
    for _ in 0..4 {
        assert_eq!(
            s.api("/api/login", json!({"token":"wrong"}), 401).await,
            "UNAUTHENTICATED"
        );
    }
    assert_eq!(
        s.api("/api/login", json!({"token":"wrong"}), 429).await,
        "RATE_LIMIT"
    );
}

#[tokio::test]
async fn two_models_tools_attachments_replay_and_restart() {
    let mut s = Server::launch().await;
    let session = s.session.clone();
    assert!(s.state().await["runs"].as_array().unwrap().is_empty());
    let input = s
        .upload("%E6%9D%90%E6%96%99.txt", "附件内容".as_bytes().to_vec())
        .await;
    assert_eq!(input["name"], "材料.txt");
    let upload = input["id"].as_str().unwrap();
    let source = format!("/api/files/{session}/{upload}");
    assert_eq!(s.get(&source).send().await.unwrap().status(), 404);
    s.queue(vec![
        tool("write", json!({"path":"result.txt","content":"副本"})),
        tool("publish_file", json!({"path":"result.txt"})),
        answer("交付完成"),
    ]);
    let prompt = s.prompt("a", None, vec![upload]);
    assert_eq!(
        s.api("/api/command", prompt.clone(), 202).await["replayed"],
        false
    );
    let first = s.wait("a", "completed").await;
    assert_eq!(first["runs"][0]["answer"], "交付完成");
    assert_eq!(first["runs"][0]["inputs"][0], input);
    let file = first["runs"][0]["results"][0]["id"].as_str().unwrap();
    let url = format!("/api/files/{session}/{file}");
    fs::write(s.path("work/result.txt"), "更新").unwrap();
    assert_eq!(
        s.get(&url).send().await.unwrap().text().await.unwrap(),
        "副本"
    );
    assert_eq!(
        s.get(&source).send().await.unwrap().text().await.unwrap(),
        "附件内容"
    );
    assert_eq!(
        s.api("/api/command", prompt.clone(), 200).await["replayed"],
        true
    );
    let mut conflict = prompt.clone();
    conflict["message"] = json!("不同");
    assert_eq!(s.api("/api/command", conflict, 409).await, "ID_CONFLICT");
    assert_eq!(
        s.api("/api/command", s.prompt("future", None, vec![]), 409)
            .await,
        "STALE_HEAD"
    );
    let changed = s
        .settings(
            json!({"type":"set_model","sessionId":session,"provider":"local","modelId":"second"}),
        )
        .await;
    assert_eq!(changed["head"], "a");
    let level = s
        .settings(json!({"type":"set_thinking_level","sessionId":session,"level":"high"}))
        .await;
    assert_eq!(level["sessionId"], session);
    assert_eq!(level["thinkingLevel"], "high");
    s.queue(vec![
        tool(
            "request_user_input",
            json!({"questions":[{"id":"tone","header":"风格","question":"如何表达？"}]}),
        ),
        answer("正式"),
    ]);
    s.api("/api/command", s.prompt("b", Some("a"), vec![]), 202)
        .await;
    let state = s.wait("b", "waiting_input").await;
    assert_eq!(
        s.api(
            "/api/command",
            json!({"type":"new_session","sessionId":session}),
            409
        )
        .await,
        "BUSY"
    );
    let respond = json!({"type":"respond_user_input","sessionId":session,"runId":"b","response":{"id":state["pending"]["id"],"answers":{"tone":"正式"}}});
    s.api("/api/command", respond, 200).await;
    let done = s.wait("b", "completed").await;
    assert_eq!(done["session"]["model"]["id"], "second");
    assert_eq!(done["usage"]["contextUsage"]["contextWindow"], 64000);
    assert_eq!(s.calls.lock().unwrap().len(), 5);
    assert_eq!(s.calls.lock().unwrap()[3]["model"], "second");
    assert_eq!(s.calls.lock().unwrap()[3]["reasoning_effort"], "high");
    assert!(
        s.calls.lock().unwrap()[0]["messages"]
            .to_string()
            .contains("附件内容")
    );
    let new = s
        .api(
            "/api/command",
            json!({"type":"new_session","sessionId":session}),
            200,
        )
        .await;
    assert_ne!(new["session"]["sessionId"], session);
    assert_eq!(new["session"]["model"]["id"], "second");
    assert_eq!(new["session"]["thinkingLevel"], "high");
    assert_eq!(s.get(&url).send().await.unwrap().status(), 404);
    s.api(
        "/api/command",
        json!({"type":"switch_session","sessionId":new["session"]["sessionId"],"targetId":session}),
        200,
    )
    .await;
    s.restart().await;
    assert_eq!(s.session, session);
    assert_eq!(s.state().await["runs"][1]["answer"], "正式");
    assert_eq!(s.api("/api/command", prompt, 200).await["replayed"], true);
    assert_eq!(
        s.get(&url).send().await.unwrap().text().await.unwrap(),
        "副本"
    );
    assert_eq!(
        fs::read_to_string(s.path("profile/web-sessions/old.jsonl")).unwrap(),
        "untouched"
    );
    assert_eq!(
        fs::read_to_string(s.path("profile/web-files/old.txt")).unwrap(),
        "untouched"
    );
}

#[tokio::test]
async fn config_masking_scope_and_unknown_fields() {
    let s = Server::launch().await;
    let stored = s.settings(json!({"type":"get_custom_providers"})).await;
    for private in ["fixture-key", "hidden-header", "legacy-private"] {
        assert!(!stored.to_string().contains(private));
    }
    assert_eq!(stored["providers"]["local"]["apiKey"], "__PIX_KEY_MASKED__");
    let probe=s.settings(json!({"type":"fetch_provider_models","api":"openai-completions","providerName":"local","baseUrl":s.model_url})).await;
    assert_eq!(probe["models"].as_array().unwrap().len(), 2);
    for destination in ["base", "model", "override"] {
        let mut edit = stored["providers"].clone();
        let other = json!("http://127.0.0.1:1/changed");
        match destination {
            "base" => edit["local"]["baseUrl"] = other,
            "model" => edit["local"]["models"][0]["baseUrl"] = other,
            _ => edit["local"]["modelOverrides"]["first"]["baseUrl"] = other,
        }
        assert_eq!(
            s.api(
                "/api/settings",
                json!({"type":"set_custom_providers","providers":edit}),
                400
            )
            .await,
            "BAD_CONFIG"
        );
    }
    s.settings(json!({"type":"set_custom_providers","providers":stored["providers"]}))
        .await;
    let disk: Value =
        serde_json::from_slice(&fs::read(s.path("profile/models.json")).unwrap()).unwrap();
    assert_eq!(disk["providers"]["local"]["apiKey"], "fixture-key");
    assert_eq!(disk["providers"]["legacy"]["apiKey"], "legacy-private");
    assert_eq!(disk["providers"]["local"]["extra"], 123);
    assert_eq!(disk["keep"], "old");
    s.settings(json!({"type":"save_preferences","sessionId":s.session,"changes":{"executionMode":"read-only","defaultAcp":true}})).await;
    let sdk: Value =
        serde_json::from_slice(&fs::read(s.path("profile/settings.json")).unwrap()).unwrap();
    let gui: Value =
        serde_json::from_slice(&fs::read(s.path("pix/pix-settings.json")).unwrap()).unwrap();
    assert_eq!(sdk["unknown"], 2);
    assert_eq!(sdk["execution"]["extra"], 1);
    assert_eq!(sdk["execution"]["mode"], "read-only");
    assert_eq!(gui["other"], 17);
    assert_eq!(gui["defaultAcp"], true);
}

#[tokio::test]
async fn stop_or_crash_during_approval_never_writes() {
    let mut s = Server::launch().await;
    let session = s.session.clone();
    for (id, base) in [("cancel", None), ("crash", Some("cancel"))] {
        s.queue(vec![tool(
            "write",
            json!({"path":"../outside.txt","content":"data"}),
        )]);
        s.api("/api/command", s.prompt(id, base, vec![]), 202).await;
        let waiting = s.wait(id, "waiting_input").await;
        assert_eq!(waiting["pending"]["purpose"], "tool_approval");
        if base.is_none() {
            s.api(
                "/api/command",
                json!({"type":"abort","sessionId":session,"runId":id}),
                200,
            )
            .await;
            s.wait(id, "cancelled").await;
        } else {
            s.restart().await;
            s.wait(id, "interrupted").await;
        }
        assert!(!s.path("outside.txt").exists());
        assert_eq!(
            s.api("/api/command", s.prompt(id, base, vec![]), 200).await["replayed"],
            true
        );
    }
    assert_eq!(s.calls.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn native_office_guides_upload_edit_publish_and_reopen() {
    let s = Server::launch().await;
    assert_eq!(s.state().await["office"], "ready");
    s.queue(vec![
        tool("load_skill", json!({"name":"docx"})),
        tool(
            "office_create",
            json!({"output":"initial.docx","content":{"paragraphs":["保留首段","旧标题"]}}),
        ),
        tool("office_validate", json!({"path":"initial.docx"})),
        answer("原始文稿已生成"),
    ]);
    s.api("/api/command", s.prompt("first", None, vec![]), 202)
        .await;
    s.wait("first", "completed").await;
    let original = fs::read(s.path("work/initial.docx")).unwrap();
    let upload = s.upload("source.docx", original.clone()).await;
    let id = upload["id"].as_str().unwrap();
    let uploaded = s.path(&format!(
        "profile/rust/web-files/{}/{id}/data.docx",
        s.session
    ));
    s.queue(vec![
        tool("office_read", json!({"path":uploaded})),
        tool(
            "office_edit",
            json!({"path":uploaded,"output":"updated.docx","operations":[
                {"action":"replace_text","paragraph":2,"find":"旧标题","replace":"新标题"}
            ]}),
        ),
        tool("publish_file", json!({"path":"updated.docx"})),
        answer("已交付"),
    ]);
    s.api(
        "/api/command",
        s.prompt("edit", Some("first"), vec![id]),
        202,
    )
    .await;
    let state = s.wait("edit", "completed").await;
    let file = state["runs"][1]["results"][0]["id"].as_str().unwrap();
    let bytes = s
        .get(&format!("/api/files/{}/{file}", s.session))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(fs::read(uploaded).unwrap(), original);
    assert_ne!(bytes.as_ref(), original);
    fs::write(s.path("work/downloaded.docx"), bytes).unwrap();
    s.queue(vec![
        tool("load_skill", json!({"name":"docx"})),
        tool("office_read", json!({"path":"downloaded.docx"})),
        answer("检查完成"),
    ]);
    s.api(
        "/api/command",
        s.prompt("verify", Some("edit"), vec![]),
        202,
    )
    .await;
    s.wait("verify", "completed").await;
    let calls = s.calls.lock().unwrap();
    let has_tool = |call: &Value, name: &str| {
        call["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["function"]["name"] == name)
    };
    assert!(has_tool(&calls[0], "load_skill"));
    assert!(!has_tool(&calls[0], "office_create"));
    assert!(has_tool(&calls[1], "office_create"));
    assert!(has_tool(&calls[4], "office_read"));
    assert!(!has_tool(&calls[8], "office_read"));
    let system = |i: usize| calls[i]["messages"][0]["content"].as_str().unwrap();
    assert!(system(1).contains("paragraphs"));
    assert_eq!(system(1), system(4));
    assert_eq!(system(0), system(8));
    assert!(!calls[8]["messages"].to_string().contains(system(1)));
    let result = calls.last().unwrap()["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()["content"]
        .as_str()
        .unwrap();
    assert!(result.contains("保留首段") && result.contains("新标题") && !result.contains("旧标题"));
}

#[tokio::test]
async fn optional_python_office_upload_edit_download_reopen() {
    let s = Server::launch().await;
    if !Command::new("python")
        .args(["-I", "-c", "import docx,pptx"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
    {
        eprintln!("Optional Python comparison unavailable.");
        return;
    }
    fs::write(s.path("work/office.py"), include_bytes!("office.py")).unwrap();
    let python = |op: &str| {
        assert!(
            Command::new("python")
                .current_dir(s.path("work"))
                .args(["office.py", op])
                .status()
                .unwrap()
                .success()
        );
    };
    python("create");
    let mut paths = Vec::new();
    let mut ids = Vec::new();
    for ext in ["docx", "pptx"] {
        let name = format!("original.{ext}");
        let data = fs::read(s.path(&format!("work/{name}"))).unwrap();
        let upload = s.upload(&name, data).await;
        let id = upload["id"].as_str().unwrap().to_owned();
        paths.push(
            s.path(&format!(
                "profile/rust/web-files/{}/{id}/data.{ext}",
                s.session
            ))
            .display()
            .to_string(),
        );
        ids.push(id);
    }
    fs::write(s.path("work/uploads.txt"), paths.join("\n")).unwrap();
    s.queue(vec![
        tool("bash", json!({"command":"python office.py edit"})),
        tool("publish_file", json!({"path":"edited.docx"})),
        tool("publish_file", json!({"path":"edited.pptx"})),
        answer("文档已交付"),
    ]);
    s.api(
        "/api/command",
        s.prompt("office", None, ids.iter().map(String::as_str).collect()),
        202,
    )
    .await;
    let done = s.wait("office", "completed").await;
    let results = done["runs"][0]["results"].as_array().unwrap();
    assert_eq!(results.len(), 2, "{done}");
    for (i, ext) in ["docx", "pptx"].iter().enumerate() {
        let file = results[i]["id"].as_str().unwrap();
        let bytes = s
            .get(&format!("/api/files/{}/{file}", s.session))
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        fs::write(s.path(&format!("work/download.{ext}")), bytes).unwrap();
        assert_eq!(
            fs::read(&paths[i]).unwrap(),
            fs::read(s.path(&format!("work/original.{ext}"))).unwrap()
        );
    }
    python("check");
}
