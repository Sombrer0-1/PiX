//! Single-agent admission, idempotency, ordering and control. No network types here.
mod protocol;
mod settings;

use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use agent_api::{
    AgentCore, AgentEvent, AgentRequest, CancellationToken, Config, Fault, Outcome, Result,
};
use chrono::Utc;
use serde_json::{Value, json};
use storage::{ImagePolicy, WebStore};
use tokio::sync::{Mutex as AsyncMutex, MutexGuard, Notify, broadcast, watch};
use tokio::time::{Instant, sleep_until};
use uuid::Uuid;

pub use protocol::valid_id;

const BUDGET: Duration = Duration::from_secs(600);
const INPUT_WAIT: Duration = Duration::from_secs(1800);

pub struct Host {
    core: Arc<dyn AgentCore>,
    store: Arc<dyn WebStore>,
    config: RwLock<Config>,
    admission: AsyncMutex<()>,
    feed: Mutex<Feed>,
    closing: CancellationToken,
    idle: Notify,
}

struct Feed {
    boot: String,
    seq: u64,
    frames: broadcast::Sender<Arc<Value>>,
    active: Option<Run>,
    // If the terminal write failed, show that failure until the session is reloaded.
    unsaved: Option<Value>,
}

struct Job {
    id: String,
    session: String,
    base: Option<String>,
    text: String,
    files: Vec<String>,
    cancel: CancellationToken,
    receipt: watch::Sender<Option<Result<()>>>,
    reschedule: Notify,
}

struct Run {
    job: Arc<Job>,
    view: Value,
    pending: Value,
    turns: usize,
    remaining: Duration,
    deadline: Instant,
    stop: Option<Outcome>,
    finishing: bool,
}

fn busy() -> Fault {
    Fault::new("BUSY", "上一条还在处理。").retry()
}
fn stale() -> Fault {
    Fault::new("STALE_SESSION", "对话已经切换。").retry()
}
fn stale_input() -> Fault {
    Fault::new("STALE_INPUT", "这个问题已经过期。")
}
fn invalid() -> Fault {
    Fault::new("INVALID", "请求字段不符合要求。")
}
fn unavailable() -> Fault {
    Fault::new("UNAVAILABLE", "服务正在关闭。").retry()
}
fn interrupted() -> Outcome {
    Outcome {
        phase: "interrupted".into(),
        failure: Some(Fault::new("INTERRUPTED", "任务已中断。").retry()),
    }
}
fn failed(fault: Fault) -> Outcome {
    Outcome {
        phase: "failed".into(),
        failure: Some(fault),
    }
}

impl Feed {
    fn publish(&mut self, mut frame: Value) {
        self.seq += 1;
        frame["seq"] = json!(self.seq);
        frame["bootId"] = json!(self.boot);
        let _ = self.frames.send(Arc::new(frame));
    }

    fn notify(&mut self) {
        if let Some(run) = &self.active
            && !run.view.is_null()
        {
            self.publish(json!({"type":"run","sessionId":run.job.session,"run":run.view,"pending":run.pending}));
        }
    }

    fn stop(&mut self, outcome: Outcome) {
        if let Some(run) = self.active.as_mut()
            && run.stop.is_none()
            && !run.finishing
        {
            run.stop = Some(outcome);
            run.phase("stopping", "正在停止");
            run.pending = Value::Null;
            run.job.cancel.cancel();
            self.notify();
        }
    }
}

impl Run {
    fn phase(&mut self, phase: &str, activity: &str) {
        if self.view.is_object() {
            self.view["phase"] = json!(phase);
            self.view["activity"] = json!(activity);
        }
    }

    fn resume(&mut self) {
        self.pending = Value::Null;
        self.phase("running", "正在生成");
        self.deadline = Instant::now() + self.remaining;
        self.job.reschedule.notify_one();
    }
}

impl Host {
    pub fn new(core: Arc<dyn AgentCore>, store: Arc<dyn WebStore>, config: Config) -> Arc<Self> {
        Arc::new(Self {
            core,
            store,
            config: RwLock::new(config),
            admission: AsyncMutex::new(()),
            feed: Mutex::new(Feed {
                boot: Uuid::new_v4().to_string(),
                seq: 0,
                frames: broadcast::channel(8).0,
                active: None,
                unsaved: None,
            }),
            closing: CancellationToken::new(),
            idle: Notify::new(),
        })
    }

    pub fn subscribe(&self) -> (Value, broadcast::Receiver<Arc<Value>>) {
        let feed = self.feed.lock().unwrap();
        (
            json!({"type":"ready","bootId":feed.boot,"seq":feed.seq}),
            feed.frames.subscribe(),
        )
    }

    pub async fn file_guard(&self, session: &str) -> Result<MutexGuard<'_, ()>> {
        let guard = self.admission.lock().await;
        if self.closing.is_cancelled() {
            return Err(unavailable());
        }
        if self.core.status()["sessionId"] != session {
            return Err(stale());
        }
        Ok(guard)
    }

    pub async fn sweep(&self) -> Result<()> {
        let _guard = self.admission.lock().await;
        if self.feed.lock().unwrap().active.is_none() && !self.closing.is_cancelled() {
            self.store.cleanup(self.core.as_ref()).await?;
        }
        Ok(())
    }

    pub async fn download_ref(&self, session: &str, id: &str) -> Result<Value> {
        let err = || Fault::new("NOT_FOUND", "没有这个文件。");
        let _guard = self.file_guard(session).await.map_err(|_| err())?;
        let runs = self.core.runs();
        let feed = self.feed.lock().unwrap();
        feed.active
            .iter()
            .map(|a| &a.view)
            .chain(runs.iter().rev().map(|r| &r.view))
            .flat_map(|v| {
                ["inputs", "results"]
                    .into_iter()
                    .filter_map(|k| v[k].as_array())
                    .flatten()
            })
            .find(|file| file["id"] == id)
            .cloned()
            .ok_or_else(err)
    }

    pub async fn sessions(&self, before: Option<String>) -> Result<Value> {
        let _guard = self.admission.lock().await;
        self.core.sessions(before).await
    }

    fn page(&self, feed: &Feed, before: Option<&str>) -> Result<Value> {
        let mut runs = self.core.runs();
        for view in feed
            .unsaved
            .iter()
            .chain(feed.active.iter().map(|r| &r.view))
            .filter(|v| v.is_object())
        {
            if let Some(row) = runs.iter_mut().rev().find(|r| r.view["id"] == view["id"]) {
                row.view = view.clone()
            }
        }
        let end = if let Some(id) = before {
            runs.iter()
                .position(|r| r.view["id"] == id)
                .ok_or_else(|| Fault::new("STALE_HEAD", "历史位置已失效。").retry())?
        } else {
            runs.len()
        };
        let mut start = end.saturating_sub(20);
        let mut page: Vec<Value> = runs.drain(start..end).map(|r| r.view).collect();
        let sizes: Vec<usize> = page.iter().map(|v| v.to_string().len() + 1).collect();
        let mut bytes = sizes.iter().sum::<usize>() + 1;
        let mut skip = 0;
        while page.len() > skip + 1 && bytes > 524288 {
            bytes -= sizes[skip];
            skip += 1;
        }
        page.drain(..skip);
        start += skip;
        let before = if start == 0 {
            Value::Null
        } else {
            page.first().map(|v| v["id"].clone()).unwrap_or_default()
        };
        Ok(json!({"runs":page,"before":before}))
    }

    fn snapshot(&self) -> Result<Value> {
        let feed = self.feed.lock().unwrap();
        let mut result = self.page(&feed, None)?;
        result["session"] = self.core.status();
        result["bootId"] = json!(feed.boot);
        result["seq"] = json!(feed.seq);
        result["pending"] = feed
            .active
            .as_ref()
            .map(|r| r.pending.clone())
            .unwrap_or_default();
        let usage = self.core.usage();
        if !usage.is_null() {
            result["usage"] = usage;
        }
        let cfg = self.config.read().unwrap();
        result["office"] = json!(if cfg.office { "ready" } else { "unavailable" });
        result["mock"] = json!(cfg.mock);
        Ok(result)
    }

    pub async fn state(&self) -> Result<Value> {
        let _guard = self.admission.lock().await;
        self.snapshot()
    }

    pub async fn history(&self, session: &str, before: &str) -> Result<Value> {
        let _guard = self.file_guard(session).await?;
        self.page(&self.feed.lock().unwrap(), Some(before))
    }

    fn refresh(&self) {
        let session = self.core.status();
        self.feed
            .lock()
            .unwrap()
            .publish(json!({"type":"refresh","sessionId":session["sessionId"]}));
    }

    pub async fn command(self: &Arc<Self>, command: Value) -> Result<Value> {
        protocol::validate(&command, "WebCommand")?;
        let session = command["sessionId"].as_str().ok_or_else(invalid)?;
        let guard = self.file_guard(session).await?;
        let op = command["type"].as_str().ok_or_else(invalid)?;
        let status = self.core.status();
        match op {
            "prompt" => {
                let (job, replay) = self.admit(&command, &status)?;
                drop(guard);
                let mut rx = job.receipt.subscribe();
                let accepted = rx
                    .wait_for(|value| value.is_some())
                    .await
                    .map_err(|_| unavailable())?
                    .clone();
                accepted.unwrap()?;
                return Ok(json!({"sessionId":session,"runId":job.id,"replayed":replay}));
            }
            "abort" => {
                let id = &command["runId"];
                let mut feed = self.feed.lock().unwrap();
                if let Some(run) = &feed.active
                    && id == &run.job.id
                {
                    feed.stop(Outcome::new("cancelled"));
                    return Ok(json!({"phase":"stopping"}));
                }
                if let Some(run) = self.core.runs().iter().find(|r| &r.view["id"] == id) {
                    return Ok(json!({"phase":run.view["phase"]}));
                }
                return Err(Fault::new("NOT_FOUND", "没有这个任务。"));
            }
            "respond_user_input" => return self.respond(&command),
            "switch_session" if command["targetId"] == status["sessionId"] => {
                return self.snapshot();
            }
            _ => {}
        }
        if self.feed.lock().unwrap().active.is_some() {
            return Err(busy());
        }
        match op {
            "new_session" if status["head"].is_null() => return self.snapshot(),
            "new_session" | "switch_session" => {
                self.core
                    .open(command["targetId"].as_str().map(str::to_owned))
                    .await?;
                self.feed.lock().unwrap().unsaved = None;
            }
            "set_session_name" => {
                let name = command["name"].as_str().ok_or_else(invalid)?.trim();
                if !(1..=80).contains(&name.chars().count()) {
                    return Err(invalid());
                }
                self.core.rename(name.to_owned()).await?;
            }
            _ => return Err(invalid()),
        }
        self.refresh();
        self.snapshot()
    }

    fn respond(&self, command: &Value) -> Result<Value> {
        let mut feed = self.feed.lock().unwrap();
        let run = feed.active.as_mut().ok_or_else(stale_input)?;
        let response = &command["response"];
        if command["runId"] != run.job.id
            || run.pending.is_null()
            || response["id"] != run.pending["id"]
            || run.stop.is_some()
            || run.finishing
        {
            return Err(stale_input());
        }
        let questions = run.pending["questions"].as_array().ok_or_else(invalid)?;
        let answers = response["answers"].as_object().ok_or_else(invalid)?;
        if answers
            .keys()
            .any(|id| !questions.iter().any(|q| q["id"] == *id))
            || (response["cancelled"] != true && answers.len() != questions.len())
        {
            return Err(invalid());
        }
        if !self.core.respond(response.clone()) {
            return Err(stale_input());
        }
        run.resume();
        feed.notify();
        Ok(Value::Null)
    }

    fn admit(self: &Arc<Self>, cmd: &Value, status: &Value) -> Result<(Arc<Job>, bool)> {
        let id = cmd["requestId"].as_str().ok_or_else(invalid)?;
        let text = cmd["message"].as_str().ok_or_else(invalid)?.trim();
        let files: Vec<String> = cmd["fileIds"]
            .as_array()
            .ok_or_else(invalid)?
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        if text.is_empty() && files.is_empty() {
            return Err(invalid());
        }
        let base = cmd["base"].as_str().map(str::to_owned);
        let conflict = || Fault::new("ID_CONFLICT", "这个请求编号已经用过。");
        let mut feed = self.feed.lock().unwrap();
        if let Some(run) = &feed.active
            && run.job.id == id
        {
            let old = &run.job;
            if old.text != text || old.files != files || old.base != base {
                return Err(conflict());
            }
            return Ok((old.clone(), true));
        }
        let job = Arc::new(Job {
            id: id.to_owned(),
            session: status["sessionId"].as_str().ok_or_else(stale)?.to_owned(),
            base,
            text: text.to_owned(),
            files,
            cancel: CancellationToken::new(),
            receipt: watch::channel(None).0,
            reschedule: Notify::new(),
        });
        if let Some(old) = self.core.runs().iter().find(|run| run.view["id"] == id) {
            if old.base != job.base
                || old.view["text"] != text
                || !old.view["inputs"].as_array().is_some_and(|list| {
                    list.iter()
                        .map(|f| f["id"].as_str().unwrap_or(""))
                        .eq(job.files.iter().map(String::as_str))
                })
            {
                return Err(conflict());
            }
            job.receipt.send_replace(Some(Ok(())));
            return Ok((job, true));
        }
        if status["head"] != cmd["base"] {
            return Err(Fault::new("STALE_HEAD", "对话已更新，请先同步。").retry());
        }
        if feed.active.is_some() {
            return Err(busy());
        }
        if status["modelReady"] != true {
            return Err(Fault::new("MODEL_REQUIRED", "请先配置模型。").retry());
        }
        feed.active = Some(Run {
            job: job.clone(),
            view: Value::Null,
            pending: Value::Null,
            turns: 0,
            remaining: BUDGET,
            deadline: Instant::now() + BUDGET,
            stop: None,
            finishing: false,
        });
        let host = self.clone();
        let owner = job.clone();
        tokio::spawn(async move { host.drive(owner).await });
        Ok((job, false))
    }

    fn event(&self, job: &Arc<Job>, event: AgentEvent) {
        let mut feed = self.feed.lock().unwrap();
        let Some(run) = feed
            .active
            .as_mut()
            .filter(|r| Arc::ptr_eq(&r.job, job) && !r.finishing)
        else {
            return;
        };
        match event {
            AgentEvent::Accepted(view) if run.view.is_null() && view["id"] == job.id => {
                run.view = view;
                if run.stop.is_some() {
                    run.phase("stopping", "正在停止")
                } else {
                    run.phase("running", "正在生成")
                }
                job.receipt.send_replace(Some(Ok(())));
            }
            AgentEvent::Accepted(_) => return,
            _ if run.stop.is_some() => return,
            AgentEvent::Turn => {
                run.turns += 1;
                if run.turns > 20 {
                    feed.stop(failed(Fault::new("LIMIT", "已达回合上限。").retry()))
                }
                return;
            }
            _ if run.view.is_null() => return,
            AgentEvent::Question(question) => {
                run.remaining = run.deadline.saturating_duration_since(Instant::now());
                run.deadline = Instant::now() + INPUT_WAIT;
                run.pending = question;
                run.phase("waiting_input", "等待回答");
                job.reschedule.notify_one();
            }
            AgentEvent::Dismissed(id) => {
                if run.pending["id"] != id {
                    return;
                }
                run.resume();
            }
            AgentEvent::Answer(mut text) => {
                if text.len() > 131072 {
                    let suffix = "\n\n（回复已截断）";
                    text.truncate(text.floor_char_boundary(131072 - suffix.len()));
                    text.push_str(suffix);
                }
                run.view["answer"] = Value::String(text);
            }
            AgentEvent::Published(results) => run.view["results"] = Value::Array(results),
            AgentEvent::Phase(phase) => run.phase(
                &phase,
                match phase.as_str() {
                    "compacting" => "正在整理上下文",
                    "retrying" => "正在重试",
                    _ => "正在生成",
                },
            ),
            AgentEvent::Tool(name) => {
                if run.view["phase"] != "running" {
                    return;
                }
                run.view["activity"] = json!(match name.as_deref() {
                    Some("read") => "正在读取文件",
                    Some("bash") => "正在执行命令",
                    Some("ls" | "find" | "grep") => "正在搜索文件",
                    Some("write" | "edit") => "正在修改文件",
                    Some("publish_file") => "正在准备下载文件",
                    None => "正在生成",
                    _ => "正在调用工具",
                });
            }
        }
        feed.notify();
    }

    async fn execute(self: &Arc<Self>, job: &Arc<Job>) -> Result<Outcome> {
        let images = {
            let prefs = &self.config.read().unwrap().preferences;
            if prefs["blockImages"] == true {
                ImagePolicy::Blocked
            } else if prefs["autoResizeImages"] == false {
                ImagePolicy::Original
            } else {
                ImagePolicy::Resize
            }
        };
        let input = self
            .store
            .prepare(&job.session, &job.text, &job.files, images, &job.cancel)
            .await?;
        if job.cancel.is_cancelled() {
            return Err(invalid());
        }
        let request = AgentRequest {
            session_id: job.session.clone(),
            run_id: job.id.clone(),
            base: job.base.clone(),
            input,
        };
        let host = Arc::downgrade(self);
        let owner = job.clone();
        self.core
            .execute(
                request,
                job.cancel.clone(),
                Arc::new(move |event| {
                    if let Some(host) = host.upgrade() {
                        host.event(&owner, event)
                    }
                }),
            )
            .await
    }

    async fn drive(self: Arc<Self>, job: Arc<Job>) {
        // A dropped HTTP request must not cancel execution. The stop token is the only signal.
        let owner = self.clone();
        let task = job.clone();
        let mut work = tokio::spawn(async move { owner.execute(&task).await });
        let result = loop {
            let deadline = self.feed.lock().unwrap().active.as_ref().unwrap().deadline;
            tokio::select! {
                output=&mut work=>break output.unwrap_or_else(|_|Err(Fault::new("INTERNAL","执行意外中断。"))),
                _=job.reschedule.notified()=>continue,
                _=sleep_until(deadline),if !job.cancel.is_cancelled()=>{
                    let mut feed=self.feed.lock().unwrap();
                    if feed.active.as_ref().is_some_and(|r|r.deadline<=Instant::now()){
                        feed.stop(failed(Fault::new("TIMEOUT","已超过时间上限。").retry()))
                    }
                }
            }
        };
        let mut outcome = {
            let mut feed = self.feed.lock().unwrap();
            let run = feed.active.as_mut().unwrap();
            if run.view.is_null() {
                let fault = result
                    .err()
                    .unwrap_or_else(|| Fault::new("INTERNAL", "发送没有完成。"));
                job.receipt.send_replace(Some(Err(fault)));
                feed.active = None;
                self.idle.notify_one();
                return;
            }
            run.finishing = true;
            if self.closing.is_cancelled() {
                interrupted()
            } else {
                run.stop
                    .take()
                    .unwrap_or_else(|| result.unwrap_or_else(|_| interrupted()))
            }
        };
        let save = self.core.finish(&job.id, outcome.clone()).await;
        if save.is_err() {
            outcome = failed(Fault::new("STORAGE", "结束状态没有写入。"))
        }
        let usage = self.core.usage();
        let mut feed = self.feed.lock().unwrap();
        let mut view = feed.active.take().unwrap().view;
        view["phase"] = json!(outcome.phase);
        view["endedAt"] = json!(Utc::now().to_rfc3339());
        if let Some(obj) = view.as_object_mut() {
            obj.remove("activity");
        }
        if let Some(error) = outcome.failure {
            view["failure"] = json!(error);
        }
        if save.is_err() {
            feed.unsaved = Some(view.clone())
        }
        let mut frame = json!({"type":"run","run":view,"pending":null,"sessionId":job.session});
        if !usage.is_null() {
            frame["usage"] = usage;
        }
        feed.publish(frame);
        self.idle.notify_one();
    }

    pub async fn shutdown(&self) {
        self.closing.cancel();
        {
            let _guard = self.admission.lock().await;
            self.feed.lock().unwrap().stop(interrupted());
        }
        while self.feed.lock().unwrap().active.is_some() {
            self.idle.notified().await;
        }
    }
}
