//! Model-facing document contracts. Only trusted built-in guides can be activated.
mod render;

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use agent_api::CancellationToken;
use office::{MAX_BYTES, ReadOptions};
use serde::Deserialize;
use serde_json::{Value, json};
use tempfile::NamedTempFile;

use super::{definition, definitions};

pub use office::guide;

pub fn definitions_for_documents(acp: bool) -> &'static [Value] {
    static COMMON: LazyLock<Vec<Value>> = LazyLock::new(|| catalog(false));
    static ACP: LazyLock<Vec<Value>> = LazyLock::new(|| catalog(true));
    if acp { &ACP } else { &COMMON }
}

fn catalog(acp: bool) -> Vec<Value> {
    let mut all = definitions(acp).to_vec();
    let path = json!({"type":"string","description":"服务器文件路径，可用附件中的 path"});
    let output =
        json!({"type":"string","description":"新文件路径，必须带正确扩展名，不能覆盖已有文件"});
    all.extend([
        definition("office_read","按指南读取文档内容。offset 从 1 开始，limit 默认 20。",json!({
            "path":path,"offset":{"type":"integer","minimum":1},"limit":{"type":"integer","minimum":1,"maximum":100},"sheet":{"type":"string"}
        }),&["path"]),
        definition("office_create","新建 docx、pptx 或 xlsx，按对应指南填写 content。",json!({
            "output":output,"content":{"type":"object","properties":{"paragraphs":{"type":"array","items":{}},"slides":{"type":"array","items":{"type":"object"}},"sheets":{"type":"array","items":{"type":"object"}}}}
        }),&["output","content"]),
        definition("office_edit","按顺序编辑，输出同格式新副本。先读取目标编号，sources 仅用于 PDF 合并。",json!({
            "path":path,"output":output,"operations":{"type":"array","minItems":1,"maxItems":office::MAX_OPERATIONS,
              "items":{"type":"object","properties":{"action":{"type":"string","enum":["replace_text","set_font","set_cell","append_rows","select_pages","merge"]}},"required":["action"]}},
            "sources":{"type":"array","maxItems":3,"items":{"type":"string"}}
        }),&["path","output","operations"]),
        definition("office_validate","检查文档结构并返回概要。不能据此推断视觉排版。",json!({"path":path}),&["path"]),
        definition("office_render","按需用本机 LibreOffice 导出 PDF，或将 xlsx 以重新计算的副本另存为 xlsx。",json!({"path":path,"output":output}),&["path","output"]),
    ]);
    all
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadRequest {
    path: PathBuf,
    offset: Option<usize>,
    limit: Option<usize>,
    sheet: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WriteCopy {
    output: PathBuf,
    path: PathBuf,
    operations: Vec<Value>,
    #[serde(default)]
    sources: Vec<PathBuf>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct New {
    output: PathBuf,
    content: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    path: PathBuf,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Convert {
    path: PathBuf,
    output: PathBuf,
}

fn parse<'a, T: Deserialize<'a>>(v: &'a Value) -> Result<T, String> {
    T::deserialize(v).map_err(|e| format!("文档工具参数不正确，{e}"))
}

fn format(path: &Path) -> Result<String, String> {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if guide(&ext).is_none() {
        return Err("仅支持 docx、pptx、xlsx、pdf。".into());
    }
    Ok(ext)
}

fn bytes(path: &Path, budget: usize) -> Result<Vec<u8>, String> {
    let meta = fs::symlink_metadata(path).map_err(|_| "找不到文档或无法读取。")?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > budget as u64 {
        return Err("要求普通非空文件，输入总量不能超过 32 MiB。".into());
    }
    let file = File::open(path).map_err(|_| "无法打开文档。")?;
    let mut data = Vec::with_capacity(meta.len() as usize + 1);
    file.take(meta.len() + 1)
        .read_to_end(&mut data)
        .map_err(|_| "无法读取文档。")?;
    if data.len() as u64 != meta.len() {
        return Err("读取期间文档发生变化，请重试。".into());
    }
    Ok(data)
}

fn check(cancel: &CancellationToken) -> Result<(), String> {
    if cancel.is_cancelled() {
        Err("文档操作已停止。".into())
    } else {
        Ok(())
    }
}

// The native writer has already re-opened and checked the result in memory.
// Publish only a complete new file, even if the output name was claimed mid-run.
fn save(
    cwd: &Path,
    output: &Path,
    data: Vec<u8>,
    cancel: &CancellationToken,
) -> Result<Value, String> {
    check(cancel)?;
    let dest = cwd.join(output);
    let parent = dest.parent().ok_or("无效的输出目录。")?;
    fs::create_dir_all(parent).map_err(|_| "无法创建输出目录。")?;
    let mut tmp = NamedTempFile::new_in(parent).map_err(|_| "无法创建临时文件。")?;
    tmp.write_all(&data)
        .and_then(|()| tmp.as_file().sync_all())
        .map_err(|_| "无法写入文档。")?;
    check(cancel)?;
    tmp.persist_noclobber(dest)
        .map_err(|_| "无法另存，目标已存在或不可写，请换一个文件名。")?;
    Ok(json!({"path":output,"size":data.len(),"validated":true}))
}

fn native(
    name: &str,
    args: &Value,
    cwd: &Path,
    cancel: &CancellationToken,
) -> Result<Value, String> {
    check(cancel)?;
    match name {
        "office_read" => {
            let ReadRequest {
                path,
                offset,
                limit,
                sheet,
            } = parse(args)?;
            let options = ReadOptions {
                offset: offset.unwrap_or(1),
                limit: limit.unwrap_or(20),
                sheet,
            };
            office::read(
                &format(&path)?,
                &bytes(&cwd.join(path), MAX_BYTES)?,
                &options,
            )
        }
        "office_validate" => {
            let Source { path } = parse(args)?;
            office::validate(&format(&path)?, &bytes(&cwd.join(path), MAX_BYTES)?)
        }
        "office_create" => {
            let New { output, content } = parse(args)?;
            let result = office::create(&format(&output)?, &content)?;
            save(cwd, &output, result, cancel)
        }
        "office_edit" => {
            let WriteCopy {
                path,
                output,
                operations,
                sources,
            } = parse(args)?;
            let kind = format(&path)?;
            if format(&output)? != kind {
                return Err("编辑副本必须与源文件同格式。".into());
            }
            if sources.len() > 3 || !sources.is_empty() && kind != "pdf" {
                return Err("只有 PDF 合并支持最多三个附加文件。".into());
            }
            let data = bytes(&cwd.join(&path), MAX_BYTES)?;
            let mut left = MAX_BYTES - data.len();
            let mut extra = Vec::with_capacity(sources.len());
            for source in sources {
                check(cancel)?;
                if format(&source)? != "pdf" {
                    return Err("附加文件必须为 PDF。".into());
                }
                let buf = bytes(&cwd.join(source), left)?;
                left -= buf.len();
                extra.push(buf);
            }
            check(cancel)?;
            let result = office::edit(&kind, &data, &operations, &extra)?;
            save(cwd, &output, result, cancel)
        }
        _ => Err("未知文档工具。".into()),
    }
}

pub(super) async fn execute(
    name: &str,
    args: &Value,
    cwd: &Path,
    cancel: &CancellationToken,
) -> Result<String, String> {
    check(cancel)?;
    if let Some(path) = args["output"].as_str() {
        let path = cwd.join(path);
        if path
            .file_name()
            .and_then(|s| s.to_str())
            .is_none_or(|s| s.contains([':', '\0']))
        {
            return Err("输出文件名无效。".into());
        }
        if path.symlink_metadata().is_ok() {
            return Err("目标已存在，请指定新文件名，不覆盖源文件。".into());
        }
    }
    let result = if name == "office_render" {
        let Convert { path, output } = parse(args)?;
        render::convert(cwd, path, output, cancel).await?
    } else {
        let signal = cancel.clone();
        let (cwd, args, name) = (cwd.to_owned(), args.clone(), name.to_owned());
        tokio::task::spawn_blocking(move || native(&name, &args, &cwd, &signal))
            .await
            .map_err(|_| "文档处理失败，原件未改动。")??
    };
    let text = result.to_string();
    if text.len() > 128 * 1024 {
        return Err("文档结果过长，请缩小 limit 后分段读取。".into());
    }
    Ok(text)
}
