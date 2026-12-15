use agent_api::{Config, Fault, IndexedRun, Result, Storage};
use chrono::Utc;
use providers::{Model, Registry};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

use crate::context::Context;

pub(crate) fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub(crate) fn invalid_record() -> Fault {
    Fault::new("STORAGE", "会话记录损坏，原文件已保留。")
}

#[derive(Default)]
pub(crate) struct Stats {
    tokens: [u64; 4],
    cost: f64,
    recent: u64,
}
const COUNTERS: [&str; 4] = ["input", "output", "cacheRead", "cacheWrite"];

impl Stats {
    fn add(&mut self, usage: &Value) {
        self.recent = 0;
        for (key, count) in COUNTERS.iter().zip(&mut self.tokens) {
            let n = usage[key].as_u64().unwrap_or_default();
            *count = count.saturating_add(n);
            self.recent = self.recent.saturating_add(n);
        }
        self.cost += usage["cost"].as_f64().unwrap_or_default();
    }
    pub fn view(&self, model: Option<&Model>) -> Value {
        let mut tokens = json!({});
        let mut total = 0u64;
        for (name, value) in COUNTERS.iter().zip(self.tokens) {
            tokens[*name] = json!(value);
            total = total.saturating_add(value);
        }
        tokens["total"] = json!(total);
        let mut usage = json!({"tokens":tokens,"cost":self.cost});
        if let Some(m) = model {
            let window = m.window().max(1);
            usage["contextUsage"] = json!({"tokens":self.recent,"contextWindow":window,"percent":self.recent as f64*100./window as f64});
        }
        usage
    }
}

pub(crate) struct Session {
    pub id: String,
    pub name: String,
    pub selection: Value,
    pub level: String,
    pub acp: bool,
    pub runs: Vec<IndexedRun>,
    pub stats: Stats,
    pub context: Context,
    created: String,
    modified: String,
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Replay {
    Full,
    Row,
    References,
}

impl Session {
    pub fn empty(config: &Config, registry: &Registry) -> Self {
        let prefs = &config.preferences;
        let mut selection = json!({"provider":prefs["defaultProvider"],"id":prefs["defaultModel"]});
        if config.mock || selection["provider"].is_null() || selection["id"].is_null() {
            selection = registry
                .available
                .first()
                .map(|m| json!({"provider":m.provider,"id":m.id}))
                .unwrap_or_default();
        }
        let mut session = Self {
            id: Uuid::new_v4().to_string(),
            name: String::new(),
            selection,
            level: prefs["defaultThinkingLevel"]
                .as_str()
                .unwrap_or("xhigh")
                .into(),
            acp: prefs["defaultAcp"] == true,
            runs: vec![],
            stats: Stats::default(),
            context: Context::default(),
            created: now(),
            modified: now(),
        };
        session.reconcile(registry);
        session
    }

    pub fn reconcile(&mut self, registry: &Registry) {
        if let Some(model) = self.model(registry) {
            self.level = model.clamp(&self.level).into();
        }
    }

    pub fn model(&self, registry: &Registry) -> Option<Arc<Model>> {
        registry.find(
            self.selection["provider"].as_str()?,
            self.selection["id"].as_str()?,
        )
    }

    pub fn head(&self) -> Option<&str> {
        self.runs.last().and_then(|r| r.view["id"].as_str())
    }

    pub fn row(&self) -> Value {
        json!({"id":self.id,"title":self.name,"created":self.created,"modified":self.modified})
    }

    pub fn cacheable(&self) -> bool {
        // A manually edited file can contain arbitrarily large metadata.
        self.name.len() + self.created.len() + self.modified.len() <= 2048
    }

    pub fn active(&self) -> bool {
        self.runs
            .last()
            .is_some_and(|r| r.view["phase"] == "running")
    }

    pub async fn restore(storage: &dyn Storage, id: &str, mode: Replay) -> Result<Self> {
        let mut session = None;
        storage
            .visit(id, &mut |entry| {
                let s = match &mut session {
                    Some(s) => s,
                    None => session.insert(Self::from_header(id, &entry)?),
                };
                s.apply_record(entry, mode)
            })
            .await?;
        session.ok_or_else(invalid_record)
    }

    fn from_header(id: &str, first: &Value) -> Result<Self> {
        if first["type"] != "start" || first["v"] != 1 || first["sessionId"] != id {
            return Err(invalid_record());
        }
        Ok(Self {
            id: id.into(),
            name: String::new(),
            selection: Value::Null,
            level: "off".into(),
            acp: first["acp"] == true,
            runs: vec![],
            stats: Stats::default(),
            context: Context::default(),
            created: String::new(),
            modified: String::new(),
        })
    }

    pub fn apply(&mut self, entry: Value) -> Result<()> {
        self.apply_record(entry, Replay::Full)
    }

    /// All modes validate the same sequence, including tool repair and block ranges.
    /// List and reference scans discard message bodies and unneeded run fields.
    fn apply_record(&mut self, mut entry: Value, mode: Replay) -> Result<()> {
        let full = mode == Replay::Full;
        entry["at"]
            .as_str()
            .ok_or_else(invalid_record)?
            .clone_into(&mut self.modified);
        match entry["type"].as_str() {
            Some("start") => {
                if self.active()
                    || entry["sessionId"] != self.id
                    || !self
                        .head()
                        .map_or_else(|| entry["base"].is_null(), |head| entry["base"] == head)
                    || !entry["run"]["id"].is_string()
                    || !entry["run"]["inputs"].is_array()
                    || !entry["run"]["results"].is_array()
                    || entry["run"]["phase"] != "running"
                    || !entry["message"]["content"].is_string()
                {
                    return Err(invalid_record());
                }
                if self.runs.is_empty() {
                    self.created = self.modified.clone();
                    self.name = entry["run"]["text"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| entry["run"]["inputs"][0]["name"].as_str())
                        .unwrap_or("新对话")
                        .chars()
                        .take(28)
                        .collect();
                }
                let level = entry["level"].as_str().ok_or_else(invalid_record)?;
                if full {
                    level.clone_into(&mut self.level);
                    self.selection = entry["model"].take();
                } else {
                    let run = entry["run"].as_object_mut().unwrap();
                    run.retain(|key, _| {
                        matches!(key.as_str(), "id" | "phase")
                            || (mode == Replay::References
                                && matches!(key.as_str(), "inputs" | "results"))
                    });
                    if mode == Replay::Row {
                        self.runs.clear();
                    }
                }
                self.runs.push(IndexedRun {
                    view: entry["run"].take(),
                    base: if full {
                        entry["base"].as_str().map(str::to_owned)
                    } else {
                        None
                    },
                    json_len: Default::default(),
                });
                self.context.push(entry["message"].take(), full);
            }
            Some("configuration") => {
                let level = entry["level"].as_str().ok_or_else(invalid_record)?;
                if full {
                    level.clone_into(&mut self.level);
                    self.selection = entry["model"].take();
                }
            }
            Some("rename") => self.name = entry["name"].as_str().ok_or_else(invalid_record)?.into(),
            Some("message") if self.active() => {
                let view = &mut self.runs.last_mut().unwrap().view;
                if full && entry["message"]["role"] == "assistant" {
                    view["answer"] = entry["answer"].take();
                    self.stats.add(&entry["usage"]);
                }
                if mode != Replay::Row && entry["file"].is_object() {
                    view["results"]
                        .as_array_mut()
                        .ok_or_else(invalid_record)?
                        .push(entry["file"].take());
                }
                self.context.push(entry["message"].take(), full);
            }
            Some("auxiliary") if self.active() => {
                if full {
                    self.stats.add(&entry["usage"]);
                }
            }
            Some("compression") if self.active() => self.context.load(entry["blocks"].take())?,
            Some("end") if self.active() && entry["id"].as_str() == self.head() => {
                if !matches!(
                    entry["outcome"]["phase"].as_str(),
                    Some("completed" | "cancelled" | "interrupted" | "failed")
                ) {
                    return Err(invalid_record());
                }
                let view = &mut self.runs.last_mut().unwrap().view;
                view["phase"] = entry["outcome"]["phase"].take();
                if full {
                    view["endedAt"] = entry["at"].take();
                    if entry["answer"].is_string() {
                        view["answer"] = entry["answer"].take();
                    }
                    if entry["outcome"]["failure"].is_object() {
                        view["failure"] = entry["outcome"]["failure"].take();
                    }
                }
                self.context.repair();
            }
            _ => return Err(invalid_record()),
        }
        Ok(())
    }

    pub fn refs(&self) -> Vec<String> {
        self.runs
            .iter()
            .flat_map(|run| {
                ["inputs", "results"].into_iter().flat_map(|field| {
                    run.view[field]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|f| f["id"].as_str().map(str::to_owned))
                })
            })
            .collect()
    }
}
