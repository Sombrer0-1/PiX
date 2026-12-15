//! PiX tools.

mod bash;
mod documents;
mod files;

use agent_api::{AgentEvent, CancellationToken, Emit};
pub use documents::{definitions_for_documents, guide};
use regex::Regex;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use tokio::sync::oneshot;
use uuid::Uuid;

fn definition(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({"name":name,"description":description,"parameters":{"type":"object","properties":properties,"required":required,"additionalProperties":false}})
}

pub fn definitions(acp: bool) -> &'static [Value] {
    static DEFINITIONS: LazyLock<(Vec<Value>, usize)> = LazyLock::new(build_definitions);
    let (defs, common) = &*DEFINITIONS;
    if acp { defs } else { &defs[..*common] }
}

fn build_definitions() -> (Vec<Value>, usize) {
    let s = json!({"type":"string"});
    let n = json!({"type":"integer","minimum":1});
    let b = json!({"type":"boolean"});
    let options = json!({"type":"array","minItems":2,"maxItems":3,"items":{"type":"object","properties":{"label":s,"description":s},"required":["label"]}});
    let questions = json!({"type":"array","minItems":1,"maxItems":3,"items":{"type":"object","properties":{"id":s,"header":s,"question":s,"options":options},"required":["id","header","question"]}});
    let edits = json!({"type":"array","minItems":1,"items":{"type":"object","properties":{"oldText":s,"newText":s},"required":["oldText","newText"]}});
    let mut defs = vec![
        definition(
            "read",
            "读取文本，offset 从第 1 行起。",
            json!({"path":s,"offset":n,"limit":n}),
            &["path"],
        ),
        definition("ls", "列出目录内容。", json!({"path":s,"limit":n}), &[]),
        definition(
            "find",
            "递归查找匹配 glob 模式的文件。",
            json!({"path":s,"pattern":s,"limit":n}),
            &["pattern"],
        ),
        definition(
            "grep",
            "按正则表达式搜索文件内容。",
            json!({"path":s,"pattern":s,"glob":s,"ignoreCase":b,"literal":b,"limit":n}),
            &["pattern"],
        ),
        definition(
            "write",
            "创建或覆盖 UTF-8 文本文件。",
            json!({"path":s,"content":s}),
            &["path", "content"],
        ),
        definition(
            "edit",
            "精准替换文件中的唯一文本，多处替换须互不重叠。",
            json!({"path":s,"edits":edits}),
            &["path", "edits"],
        ),
        definition(
            "bash",
            "在当前工作目录执行 Bash 命令，timeout 单位为秒。",
            json!({"command":s,"timeout":n}),
            &["command"],
        ),
        definition(
            "publish_file",
            "将完成的普通文件复制为独立副本并提供下载。",
            json!({"path":s}),
            &["path"],
        ),
        definition(
            "request_user_input",
            "需要用户回答时提出一到三个简短问题。",
            json!({"questions":questions}),
            &["questions"],
        ),
        definition(
            "load_skill",
            "加载当前任务的文档指南和原生工具。使用格式名，如 docx。",
            json!({"name":{"type":"string","enum":["docx","pptx","xlsx","pdf"]}}),
            &["name"],
        ),
    ];
    let common = defs.len();
    let ranges = json!({"type":"array","items":{"type":"object","properties":{"startId":s,"endId":s,"summary":s,"topic":s},"required":["startId","endId","summary"]}});
    defs.extend([
        definition(
            "compress",
            "按 acp_status 给出的消息编号将完整的旧轮次替换为摘要。",
            json!({"topic":s,"content":ranges}),
            &["topic", "content"],
        ),
        definition(
            "decompress",
            "恢复摘要对应的原始消息。",
            json!({"blockId":s,"full":b}),
            &["blockId"],
        ),
        definition(
            "search_context",
            "检索原始上下文中的关键词。",
            json!({"query":s}),
            &["query"],
        ),
        definition(
            "acp_status",
            "查看可压缩的旧轮次、消息编号和压缩块。",
            json!({"scope":s,"view":s}),
            &[],
        ),
    ]);
    (defs, common)
}

#[derive(Default)]
pub struct Input {
    pending: Mutex<Option<(Value, oneshot::Sender<Value>)>>,
}
impl Input {
    pub fn respond(&self, response: Value) -> bool {
        let mut slot = self.pending.lock().unwrap();
        let Some((request, _)) = &*slot else {
            return false;
        };
        if response["id"] != request["id"] {
            return false;
        }
        if response["cancelled"] != true {
            if request["purpose"] == "tool_approval"
                && !matches!(
                    response["answers"]["approval"].as_str(),
                    Some("允许执行" | "拒绝")
                )
            {
                return false;
            }
            for q in request["questions"].as_array().into_iter().flatten() {
                if !response["answers"][q["id"].as_str().unwrap_or("")].is_string() {
                    return false;
                }
            }
        }
        slot.take().unwrap().1.send(response).is_ok()
    }

    async fn ask(
        &self,
        mut req: Value,
        cancel: &CancellationToken,
        emit: &Emit,
    ) -> Result<Value, String> {
        let id = Uuid::new_v4().to_string();
        req["id"] = json!(id);
        let (tx, rx) = oneshot::channel();
        *self.pending.lock().unwrap() = Some((req.clone(), tx));
        emit(AgentEvent::Question(req));
        let response = tokio::select! {
            biased;
            _=cancel.cancelled()=>Err("已停止等待。".to_string()),
            value=rx=>value.map_err(|_|"问题已关闭。".to_string())
        };
        self.pending.lock().unwrap().take();
        emit(AgentEvent::Dismissed(id));
        let response = response?;
        if response["cancelled"] == true {
            return Err("用户已取消回答。".into());
        }
        Ok(response["answers"].clone())
    }
}

fn questions(args: &Value) -> Result<Value, String> {
    let list = args["questions"].as_array().ok_or("缺少问题列表")?;
    if !(1..=3).contains(&list.len()) {
        return Err("需要一至三个问题".into());
    }
    for (index, q) in list.iter().enumerate() {
        if ["id", "header", "question"]
            .iter()
            .any(|k| q[*k].as_str().is_none_or(|s| s.trim().is_empty()))
            || list[..index].iter().any(|prev| prev["id"] == q["id"])
        {
            return Err("问题内容或编号无效".into());
        }
        if let Some(opts) = q.get("options") {
            let options = opts.as_array().ok_or("问题选项无效")?;
            if !(2..=3).contains(&options.len())
                || options.iter().any(|o| {
                    o["label"].as_str().is_none_or(|s| s.trim().is_empty())
                        || o.get("description").is_some_and(|d| !d.is_string())
                        || o.as_object()
                            .is_none_or(|v| v.keys().any(|k| k != "label" && k != "description"))
                })
            {
                return Err("问题应包含两个或三个选项".into());
            }
        }
        if q.as_object().is_none_or(|v| {
            v.keys()
                .any(|k| !matches!(k.as_str(), "id" | "header" | "question" | "options"))
        }) {
            return Err("问题字段无效".into());
        }
    }
    Ok(json!({"questions":list}))
}

fn outside(path: &Path, cwd: &Path) -> bool {
    if path
        .components()
        .any(|c| c == std::path::Component::ParentDir)
    {
        return true;
    }
    let mut parent = path;
    loop {
        if let Ok(target) = parent.canonicalize() {
            return !cwd
                .canonicalize()
                .is_ok_and(|root| target.starts_with(root));
        }
        if parent.symlink_metadata().is_ok() {
            return true;
        }
        let Some(next) = parent.parent() else {
            return true;
        };
        parent = next;
    }
}

static RISK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)\b(?:shutdown|reboot|restart-computer|format\s+[a-z]:|git\s+(?:reset\s+--hard|clean\s+-[a-z]+|(?:checkout|restore)\s+--\s+(?:\.|/|:/))|rm\s+-[a-z]*[rf][a-z]*\s+(?:/|~|\$home|\.\.)(?:\s|$)|(?:remove-item|rm)\b[^;&|]*-recurse\b[^;&|]*-force\b|(?:rd|rmdir|del|erase)\b[^;&|]*/[sq]\b)"
).unwrap()
});

pub struct Execution<'a> {
    pub cwd: &'a Path,
    pub mode: &'a str,
    pub cancel: &'a CancellationToken,
    pub emit: &'a Emit,
    pub input: &'a Input,
}

impl Execution<'_> {
    pub async fn run(&self, name: &str, args: &Value) -> Result<String, String> {
        if self.cancel.is_cancelled() {
            return Err("已停止".into());
        }
        if name == "request_user_input" {
            return self
                .input
                .ask(questions(args)?, self.cancel, self.emit)
                .await
                .map(|answers| answers.to_string());
        }
        if self.mode == "read-only"
            && !matches!(
                name,
                "read" | "grep" | "find" | "ls" | "office_read" | "office_validate"
            )
        {
            return Err("只读模式不允许此操作。".into());
        }
        let output = matches!(name, "office_create" | "office_edit" | "office_render");
        let field = if output { "output" } else { "path" };
        let path: PathBuf = self.cwd.join(args[field].as_str().unwrap_or("."));
        let command = args["command"].as_str().unwrap_or_default();
        if (matches!(name, "read" | "write" | "edit") || output)
            && args[field].as_str().is_none_or(str::is_empty)
        {
            return Err("缺少文件路径".into());
        }
        let writes = matches!(name, "write" | "edit") || output;
        if writes {
            #[cfg(unix)]
            if let Some(s) = args[field].as_str()
                && (s.starts_with(r"\\")
                    || matches!(
                        s.as_bytes(),
                        [b'a'..=b'z' | b'A'..=b'Z', b':', b'/' | b'\\', ..]
                    ))
            {
                return Err("当前系统要求使用 Linux 路径。".into());
            }
            let leaf = path
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_ascii_uppercase();
            if matches!(leaf.as_str(), "NUL" | "CON" | "AUX" | "PRN")
                || matches!(
                    leaf.as_bytes(),
                    [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']
                )
            {
                return Err("请使用普通文件名。".into());
            }
        }
        let reason = match name {
            _ if writes && self.mode != "unattended" && outside(&path, self.cwd) => Some(format!(
                "要修改工作目录外的文件 {}，允许执行吗？",
                path.display()
            )),
            "bash" if self.mode != "unattended" && RISK.is_match(command) => {
                Some(format!("此命令可能产生不可逆影响，允许执行吗？\n{command}"))
            }
            _ => None,
        };
        if let Some(question) = reason {
            let req = json!({"purpose":"tool_approval","questions":[{"id":"approval","header":"确认执行","question":question,"options":[{"label":"允许执行"},{"label":"拒绝"}]}]});
            let response = self.input.ask(req, self.cancel, self.emit).await?;
            if response["approval"] != "允许执行" || self.cancel.is_cancelled() {
                return Err("已拒绝执行。".into());
            }
        }
        if name == "bash" {
            if command.trim().is_empty() {
                return Err("缺少命令".into());
            }
            return bash::run(
                self.cwd,
                command,
                args["timeout"].as_u64().unwrap_or(120),
                self.cancel,
            )
            .await;
        }
        if name.starts_with("office_") {
            return documents::execute(name, args, self.cwd, self.cancel).await;
        }
        let signal = self.cancel.clone();
        let name = name.to_owned();
        let args = args.clone();
        tokio::task::spawn_blocking(move || files::run(&path, &name, &args, &signal))
            .await
            .map_err(|e| e.to_string())?
    }
}
