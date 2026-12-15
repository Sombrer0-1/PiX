//! Rust-only boundary between the conversation engine, the application and its disk adapter.
//! JSON documents follow Web v1 for views, file references, usage, models and user input.
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::SystemTime;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
pub use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Fault {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

impl Fault {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
            retryable: false,
        }
    }
    pub fn retry(mut self) -> Self {
        self.retryable = true;
        self
    }
}
impl std::fmt::Display for Fault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for Fault {}
pub type Result<T> = std::result::Result<T, Fault>;

#[derive(Clone, Default)]
pub struct Config {
    pub cwd: PathBuf,
    pub office: bool,
    pub mock: bool,
    /// Raw models.json.providers (not the containing object). Secrets stay inside the backend.
    pub providers: Value,
    /// Raw auth.json.
    pub auth: Value,
    /// Web v1 Preferences (flat, including defaultProvider/defaultModel/defaultThinkingLevel).
    pub preferences: Value,
}

#[derive(Default)]
pub struct PreparedInput {
    /// Text supplied to the model, possibly with material appended by the service.
    pub text: String,
    pub display_text: String,
    /// Records {path, name, kind, size?, content?}. If omitted, text is treated as fully prepared.
    pub attachments: Vec<Value>,
    /// Records {data: base64, mimeType: string}.
    pub images: Vec<Value>,
    /// Public FileRef records, in request order.
    pub inputs: Vec<Value>,
}

pub struct AgentRequest {
    pub session_id: String,
    pub run_id: String,
    pub base: Option<String>,
    pub input: PreparedInput,
}

#[derive(Clone, Debug)]
pub enum AgentEvent {
    Accepted(Value), // RunView, only once the first message has persisted
    Turn,
    Answer(String), // full current answer
    Phase(String),  // running, retrying, compacting
    Tool(Option<String>),
    Published(Vec<Value>), // all result FileRefs so far
    Question(Value),
    Dismissed(String),
}

pub type Emit = Arc<dyn Fn(AgentEvent) + Send + Sync>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Outcome {
    pub phase: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<Fault>,
}

impl Outcome {
    pub fn new(phase: &str) -> Self {
        Self {
            phase: phase.into(),
            failure: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct IndexedRun {
    pub base: Option<String>,
    pub view: Value,
    /// Serialized length of the final, immutable view. Leave empty while running.
    pub json_len: OnceLock<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SessionRevision {
    pub modified: SystemTime,
    pub len: u64,
    /// Storage-specific file identity and change markers. The engine only
    /// compares these for equality, never interpreting platform details.
    pub identity: [u64; 4],
}

#[derive(Debug, Clone)]
pub struct SessionFile {
    pub id: String,
    /// For session list display only.
    pub revision: Option<SessionRevision>,
}

#[async_trait]
pub trait Storage: Send + Sync {
    /// Persisted session IDs, most recently appended first. No file extension.
    async fn list(&self) -> Result<Vec<SessionFile>>;
    /// Read the ordered JSON records for an existing session.
    async fn load(&self, id: &str) -> Result<Vec<Value>>;
    /// Read in order, stopping on the first storage or visitor error.
    async fn visit(
        &self,
        id: &str,
        visit: &mut (dyn FnMut(Value) -> Result<()> + Send),
    ) -> Result<()> {
        for entry in self.load(id).await? {
            visit(entry)?;
        }
        Ok(())
    }
    /// Append one JSON record durably, returning it for in-memory application.
    /// Create the file on first write.
    async fn append(&self, id: &str, entry: Value) -> Result<Value>;
    /// Copy a regular file and return a public FileRef.
    async fn publish(
        &self,
        session_id: &str,
        path: &Path,
        cancel: CancellationToken,
    ) -> Result<Value>;
}

#[async_trait]
pub trait AgentCore: Send + Sync {
    /// WebSession including head, which advances when Accepted is emitted.
    fn status(&self) -> Value;
    fn usage(&self) -> Value;
    /// Oldest first, includes any accepted live run.
    fn runs(&self) -> Vec<IndexedRun>;
    /// Visit the same runs while the engine may hold its state lock.
    /// Keep the callback short and do not call back into the engine.
    fn with_runs(&self, visit: &mut dyn FnMut(&[IndexedRun])) {
        visit(&self.runs());
    }
    async fn sessions(&self, before: Option<String>) -> Result<Value>;
    /// None creates a new session. Restore interrupted runs on opening an existing one.
    async fn open(&self, target: Option<String>) -> Result<()>;
    async fn rename(&self, name: String) -> Result<()>;
    /// For attachment retention. Unknown/damaged session is an error, not an empty set.
    async fn references(&self, session_id: &str) -> Result<Vec<String>>;

    /// Unwrapped Web v1 ModelInfo[] and AuthStatusMap. Never expose raw credentials.
    fn models(&self) -> Vec<Value>;
    fn auth_status(&self) -> Value;
    /// Whether the immutable model catalog authorizes a stored key at this exact listing URL.
    fn builtin_listing_allowed(&self, _provider: &str, _base_url: &str) -> bool {
        false
    }
    /// Apply a new settings snapshot. Only future sessions use changed defaults.
    fn configure(&self, config: Arc<Config>) -> Result<()>;
    /// Current session only. Caller persists the resulting defaults after success.
    async fn set_model(&self, provider: String, id: String) -> Result<()>;
    async fn set_thinking(&self, level: String) -> Result<()>;

    /// Err only before acceptance. CancellationToken is the authoritative stop signal.
    async fn execute(
        &self,
        request: AgentRequest,
        cancel: CancellationToken,
        emit: Emit,
    ) -> Result<Outcome>;
    /// Called by the service after stop, timeout and normal completion are arbitrated.
    async fn finish(&self, run_id: &str, outcome: Outcome) -> Result<()>;
    /// Web v1 RequestUserInputResponse. False rejects stale/invalid answers.
    fn respond(&self, response: Value) -> bool;
}
