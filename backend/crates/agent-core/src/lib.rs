//! PiX agent-core.

//! The service owns admission and terminal arbitration. The engine owns the
//! conversation and is the sole producer of its append-only session records.
mod context;
mod execution;
mod session;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use agent_api::{
    AgentCore, AgentRequest, CancellationToken, Config, Emit, Fault, IndexedRun, Outcome, Result,
    SessionRevision, Storage,
};
use async_trait::async_trait;
use providers::{Client, Registry};
use serde_json::{Value, json};
use tokio::sync::Mutex as AsyncMutex;

use session::{Replay, Session, now};

struct CachedRow {
    revision: SessionRevision,
    row: Value,
}

struct State {
    config: Arc<Config>,
    registry: Registry,
    session: Session,
    pending_end: Option<Value>,
    rows: HashMap<String, CachedRow>,
}
impl State {
    fn mode(&self) -> &str {
        self.config.preferences["executionMode"]
            .as_str()
            .unwrap_or("approval")
    }
}

struct Engine {
    client: Client,
    storage: Arc<dyn Storage>,
    state: Mutex<State>,
    exclusive: AsyncMutex<()>,
    input: tools::Input,
}

fn busy() -> Fault {
    Fault::new("BUSY", "上一条还在处理。").retry()
}
fn missing_model() -> Fault {
    Fault::new("MODEL_REQUIRED", "当前模型不可用，请选择已配置的模型。").retry()
}

pub async fn create(
    config: impl Into<Arc<Config>>,
    storage: Arc<dyn Storage>,
) -> Result<Arc<dyn AgentCore>> {
    let config = config.into();
    let registry = Registry::new(&config);
    let session = Session::empty(&config, &registry);
    let engine = Engine {
        client: Client::new()?,
        storage,
        state: Mutex::new(State {
            config,
            registry,
            session,
            pending_end: None,
            rows: HashMap::new(),
        }),
        exclusive: AsyncMutex::new(()),
        input: tools::Input::default(),
    };
    for file in engine.storage.list().await? {
        if engine.open(Some(file.id)).await.is_ok() {
            break;
        }
    }
    Ok(Arc::new(engine))
}

impl Engine {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }
    fn idle(&self) -> Result<tokio::sync::MutexGuard<'_, ()>> {
        let guard = self.exclusive.try_lock().map_err(|_| busy())?;
        if self.state().session.active() {
            return Err(busy());
        }
        Ok(guard)
    }

    async fn append(&self, mut entry: Value) -> Result<()> {
        let session_id = self.state().session.id.clone();
        // A failed terminal write must neither trap the session in BUSY nor let
        // a later start overtake the missing record. Switching away is still safe:
        // re-opening the old session will recover the interrupted run.
        let pending = self.state().pending_end.clone();
        if let Some(end) = pending {
            self.storage.append(&session_id, end).await?;
            self.state().pending_end = None;
        }
        entry["at"] = json!(now());
        let entry = self.storage.append(&session_id, entry).await?;
        self.state().session.apply(entry)
    }

    async fn select(&self, model: Value, level: &str) -> Result<()> {
        let event = json!({"type":"configuration","model":model,"level":level,"at":now()});
        let persisted = !self.state().session.runs.is_empty();
        if persisted {
            self.append(event).await
        } else {
            self.state().session.apply(event)
        }
    }
}

#[async_trait]
impl AgentCore for Engine {
    fn status(&self) -> Value {
        let state = self.state();
        let s = &state.session;
        let model = s.model(&state.registry);
        let mut status = json!({
            "sessionId":s.id,"modelReady":model.is_some(),"head":s.head(),"executionMode":state.mode(),
            "thinkingLevel":s.level,"acp":{"enabled":s.acp,"locked":s.head().is_some()}
        });
        if !s.name.is_empty() {
            status["sessionName"] = json!(s.name)
        }
        if model.is_some() {
            status["model"] = s.selection.clone();
        }
        status
    }

    fn usage(&self) -> Value {
        let state = self.state();
        state
            .session
            .stats
            .view(state.session.model(&state.registry).as_deref())
    }
    fn runs(&self) -> Vec<IndexedRun> {
        self.state().session.runs.clone()
    }
    fn with_runs(&self, visit: &mut dyn FnMut(&[IndexedRun])) {
        visit(&self.state().session.runs);
    }
    async fn sessions(&self, before: Option<String>) -> Result<Value> {
        let list = self.storage.list().await?;
        let start = match before {
            None => 0,
            Some(id) => {
                list.iter()
                    .position(|s| s.id == id)
                    .ok_or_else(|| Fault::new("STALE_HEAD", "对话列表已变更。").retry())?
                    + 1
            }
        };
        let mut rows = vec![];
        for file in list.iter().skip(start).take(30) {
            let id = &file.id;
            {
                let mut state = self.state();
                if state.session.id == *id {
                    rows.push(state.session.row());
                    continue;
                }
                if let Some(cached) = state.rows.get(id)
                    && Some(cached.revision) == file.revision
                {
                    rows.push(cached.row.clone());
                    continue;
                }
                state.rows.remove(id);
            }
            let Ok(session) = Session::restore(&*self.storage, id, Replay::Row).await else {
                continue;
            };
            let row = session.row();
            if let Some(revision) = file.revision
                && session.cacheable()
            {
                let mut state = self.state();
                if state.rows.len() >= 120 {
                    state.rows.clear();
                }
                state.rows.insert(
                    id.clone(),
                    CachedRow {
                        revision,
                        row: row.clone(),
                    },
                );
            }
            rows.push(row);
        }
        let before = if list.len() > start + 30 {
            Some(&list[start + 29].id)
        } else {
            None
        };
        let mut page = json!({"before":before});
        page["sessions"] = Value::Array(rows);
        Ok(page)
    }
    async fn open(&self, target: Option<String>) -> Result<()> {
        let _guard = self.idle()?;
        let next = if let Some(id) = target {
            self.state().rows.remove(&id);
            let mut restored = Session::restore(&*self.storage, &id, Replay::Full).await?;
            if restored.active() {
                let entry = json!({"type":"end","id":restored.head(),"at":now(),"outcome":{
                    "phase":"interrupted","failure":Fault::new("INTERRUPTED","任务已中断，未自动重做。").retry()
                }});
                let entry = self.storage.append(&id, entry).await?;
                restored.apply(entry)?;
            }
            restored.reconcile(&self.state().registry);
            restored
        } else {
            let state = self.state();
            Session::empty(&state.config, &state.registry)
        };
        let mut state = self.state();
        state.session = next;
        state.pending_end = None;
        Ok(())
    }
    async fn rename(&self, name: String) -> Result<()> {
        let _guard = self.idle()?;
        if self.state().session.runs.is_empty() || name.trim().is_empty() {
            return Err(Fault::new("INVALID", "请先保存对话。"));
        }
        self.append(json!({"type":"rename","name":name})).await
    }
    async fn references(&self, session_id: &str) -> Result<Vec<String>> {
        {
            let state = self.state();
            if state.session.id == session_id {
                return Ok(state.session.refs());
            }
        }
        Ok(
            Session::restore(&*self.storage, session_id, Replay::References)
                .await?
                .refs(),
        )
    }
    fn models(&self) -> Vec<Value> {
        self.state()
            .registry
            .available
            .iter()
            .map(|m| m.info())
            .collect()
    }
    fn auth_status(&self) -> Value {
        self.state().registry.status.clone()
    }
    fn builtin_listing_allowed(&self, provider: &str, base_url: &str) -> bool {
        Registry::builtin_listing_allowed(provider, base_url)
    }
    fn configure(&self, config: Arc<Config>) -> Result<()> {
        let _guard = self.idle()?;
        let reusable = {
            let state = self.state();
            state.registry.matches_config(&state.config, &config)
        };
        let registry = (!reusable).then(|| Registry::new(&config));
        let mut state = self.state();
        if let Some(registry) = registry {
            state.registry = registry;
        }
        let State {
            session, registry, ..
        } = &mut *state;
        if session.selection.is_null() && session.runs.is_empty() {
            let default = Session::empty(&config, registry);
            session.selection = default.selection;
            session.level = default.level;
        }
        session.reconcile(registry);
        state.config = config;
        Ok(())
    }
    async fn set_model(&self, provider: String, id: String) -> Result<()> {
        let _guard = self.idle()?;
        let level = {
            let state = self.state();
            let model = state
                .registry
                .find(&provider, &id)
                .ok_or_else(missing_model)?;
            model.clamp(&state.session.level)
        };
        self.select(json!({"provider":provider,"id":id}), level)
            .await
    }
    async fn set_thinking(&self, level: String) -> Result<()> {
        let _guard = self.idle()?;
        let (selection, level) = {
            let state = self.state();
            let model = state
                .session
                .model(&state.registry)
                .ok_or_else(missing_model)?;
            (state.session.selection.clone(), model.clamp(&level))
        };
        self.select(selection, level).await
    }

    async fn execute(
        &self,
        request: AgentRequest,
        cancel: CancellationToken,
        emit: Emit,
    ) -> Result<Outcome> {
        let _guard = self.idle()?;
        self.run(request, cancel, emit).await
    }

    async fn finish(&self, run_id: &str, outcome: Outcome) -> Result<()> {
        let _guard = self.exclusive.try_lock().map_err(|_| busy())?;
        let answer = {
            let state = self.state();
            let run = state
                .session
                .runs
                .iter()
                .rev()
                .find(|r| r.view["id"] == run_id)
                .ok_or_else(|| Fault::new("NOT_FOUND", "没有这个任务。"))?;
            if run.view["phase"] != "running" {
                return Ok(());
            }
            run.view["answer"].clone()
        };
        let mut entry = json!({"type":"end","id":run_id,"outcome":outcome,"at":now()});
        entry["answer"] = answer;
        let session = self.state().session.id.clone();
        if let Err(error) = self.storage.append(&session, entry.clone()).await {
            entry["outcome"] =
                json!({"phase":"failed","failure":Fault::new("STORAGE","结束状态没有写入。")});
            let mut state = self.state();
            state.session.apply(entry.clone())?;
            state.pending_end = Some(entry);
            return Err(error);
        }
        self.state().session.apply(entry)
    }
    fn respond(&self, response: Value) -> bool {
        self.input.respond(response)
    }
}
