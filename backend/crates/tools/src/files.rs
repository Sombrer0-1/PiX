use std::fmt::Write;
use std::fs;
use std::io::{self, BufRead, BufReader, Read};
use std::path::Path;

use agent_api::CancellationToken;
use globset::Glob;
use regex::RegexBuilder;
use serde_json::Value;
use walkdir::WalkDir;

const OUTPUT_CAP: usize = 65536;

fn text(source: &Value) -> Result<&str, String> {
    source.as_str().ok_or_else(|| "缺少文本参数".into())
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

// Same terminator and UTF-8 handling as BufRead::lines, reusing a single allocation.
fn next_line<'a>(reader: &mut impl BufRead, line: &'a mut String) -> io::Result<Option<&'a str>> {
    line.clear();
    if reader.read_line(line)? == 0 {
        return Ok(None);
    }
    if let Some(s) = line.strip_suffix('\n') {
        Ok(Some(s.strip_suffix('\r').unwrap_or(s)))
    } else {
        Ok(Some(line))
    }
}

fn read(path: &Path, max: u64) -> Result<String, String> {
    if !path.is_file() {
        return Err("不是普通文件".into());
    }
    let file = fs::File::open(path).map_err(err)?;
    let mut data = String::new();
    file.take(max + 1).read_to_string(&mut data).map_err(err)?;
    if data.len() > max as usize {
        return Err("文件过大，请分段读取。".into());
    }
    Ok(data)
}

fn edit(path: &Path, args: &Value, cancel: &CancellationToken) -> Result<String, String> {
    let mut data = read(path, 16 << 20)?;
    let edits = match &args["edits"] {
        Value::Array(a) if !a.is_empty() => a.as_slice(),
        Value::Null if args["oldText"].is_string() => std::slice::from_ref(args),
        _ => return Err("需要 edits 数组".into()),
    };
    let mut ranges = Vec::with_capacity(edits.len());
    let crlf = data.contains("\r\n");
    for e in edits {
        let normalize = |s: &str| {
            if crlf {
                s.replace("\r\n", "\n").replace('\n', "\r\n")
            } else {
                s.to_owned()
            }
        };
        let old = normalize(text(&e["oldText"])?);
        let new = normalize(text(&e["newText"])?);
        let Some(i) = data.find(&old) else {
            return Err("未找到目标文本".into());
        };
        if old.is_empty() || data.rfind(&old) != Some(i) {
            return Err("目标文本必须唯一".into());
        }
        ranges.push((i, i + old.len(), new));
    }
    ranges.sort_by_key(|(i, _, _)| *i);
    let mut until = data.len();
    for (start, end, replace) in ranges.into_iter().rev() {
        if end > until {
            return Err("编辑范围重叠".into());
        }
        data.replace_range(start..end, &replace);
        until = start;
    }
    if cancel.is_cancelled() {
        return Err("已停止".into());
    }
    fs::write(path, data).map_err(err)?;
    Ok(format!("已替换 {} 处", edits.len()))
}

fn search(
    path: &Path,
    name: &str,
    args: &Value,
    limit: usize,
    cancel: &CancellationToken,
) -> Result<String, String> {
    let mut out = String::new();
    let mut count = 0;
    let glob = if name == "find" {
        Some(text(&args["pattern"])?)
    } else {
        args["glob"].as_str()
    };
    let matcher = glob
        .map(|s| Glob::new(s).map(|g| g.compile_matcher()))
        .transpose()
        .map_err(err)?;
    let regex = if name == "grep" {
        let pattern = text(&args["pattern"])?;
        let pattern = if args["literal"] == true {
            regex::escape(pattern)
        } else {
            pattern.to_owned()
        };
        Some(
            RegexBuilder::new(&pattern)
                .case_insensitive(args["ignoreCase"] == true)
                .size_limit(1024 * 1024)
                .build()
                .map_err(err)?,
        )
    } else {
        None
    };
    let mut walk = WalkDir::new(path).max_open(8);
    let mut buffer = String::new();
    if name == "ls" {
        walk = walk.min_depth(1).max_depth(1)
    }
    for item in walk {
        if cancel.is_cancelled() || out.len() >= OUTPUT_CAP || count >= limit {
            break;
        }
        let Ok(item) = item else { continue };
        let entry = item.path();
        let relative = if path == entry {
            entry
        } else {
            entry.strip_prefix(path).unwrap_or(entry)
        };
        if matcher
            .as_ref()
            .is_some_and(|g| !g.is_match(relative) && !g.is_match(item.file_name()))
        {
            continue;
        }
        if let Some(re) = &regex {
            if !item.file_type().is_file() {
                continue;
            }
            let Ok(file) = fs::File::open(entry) else {
                continue;
            };
            let mut reader = BufReader::new(file.take(4 << 20));
            for i in 0.. {
                let Ok(Some(line)) = next_line(&mut reader, &mut buffer) else {
                    break;
                };
                if cancel.is_cancelled() || out.len() >= OUTPUT_CAP || count >= limit {
                    break;
                }
                if line.contains('\0') {
                    break;
                }
                if re.is_match(line) {
                    let len = line.char_indices().nth(1024).map_or(line.len(), |(n, _)| n);
                    writeln!(out, "{}:{}: {}", relative.display(), i + 1, &line[..len]).unwrap();
                    count += 1;
                }
            }
            if buffer.capacity() > OUTPUT_CAP {
                buffer = String::new();
            }
        } else if entry != path {
            out.push_str(&relative.to_string_lossy());
            if item.file_type().is_dir() {
                out.push('/');
            }
            out.push('\n');
            count += 1;
        }
    }
    Ok(out)
}

pub(crate) fn run(
    path: &Path,
    name: &str,
    args: &Value,
    cancel: &CancellationToken,
) -> Result<String, String> {
    if cancel.is_cancelled() {
        return Err("已停止".into());
    }
    let limit = args["limit"]
        .as_u64()
        .unwrap_or(if name == "read" { 2000 } else { 500 })
        .clamp(1, 10000) as usize;
    match name {
        "write" => {
            let body = text(&args["content"])?;
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).map_err(err)?
            }
            if path.exists() && !path.is_file() {
                return Err("目标不是普通文件".into());
            }
            fs::write(path, body).map_err(err)?;
            Ok(format!("已写入 {} 字节", body.len()))
        }
        "edit" => edit(path, args, cancel),
        "read" => {
            if !path.is_file() {
                return Err("不是普通文件".into());
            }
            let file = fs::File::open(path).map_err(err)?;
            let start = args["offset"].as_u64().unwrap_or(1).saturating_sub(1) as usize;
            let mut out = String::new();
            let mut reader = BufReader::new(file.take(32 << 20));
            let mut buffer = String::new();
            for n in 0.. {
                let Some(line) = next_line(&mut reader, &mut buffer).transpose() else {
                    break;
                };
                if cancel.is_cancelled() {
                    return Err("已停止".into());
                }
                let line = line.map_err(err)?;
                if n < start {
                    continue;
                }
                if n - start >= limit || out.len() + line.len() > OUTPUT_CAP {
                    let len = line
                        .floor_char_boundary(OUTPUT_CAP.saturating_sub(out.len()).min(line.len()));
                    if n - start < limit {
                        out.push_str(&line[..len]);
                    }
                    out.push_str(&format!("\n[输出已截断，下一段从第 {} 行开始]", n + 1));
                    break;
                }
                out.push_str(line);
                out.push('\n');
            }
            Ok(out)
        }
        "find" | "grep" | "ls" => search(path, name, args, limit, cancel),
        _ => Err(format!("未知工具 {name}")),
    }
}
