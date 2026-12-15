//! In-memory document operations. Filesystem access and execution policy live in tools.
mod document_xml;
mod docx;
mod package;
mod pdf;
mod pptx;
mod xlsx;

use serde_json::Value;

pub const MAX_BYTES: usize = 32 << 20;
pub const MAX_OPERATIONS: usize = 128;

/// Resolve only the bundled guides. No request can choose a file on disk.
pub fn guide(name: &str) -> Option<&'static str> {
    match name {
        "docx" => Some(include_str!("../skills/docx/SKILL.md")),
        "pptx" => Some(include_str!("../skills/pptx/SKILL.md")),
        "xlsx" => Some(include_str!("../skills/xlsx/SKILL.md")),
        "pdf" => Some(include_str!("../skills/pdf/SKILL.md")),
        _ => None,
    }
}

#[derive(Debug, Clone)]
pub struct ReadOptions {
    pub offset: usize,
    pub limit: usize,
    pub sheet: Option<String>,
}

impl Default for ReadOptions {
    fn default() -> Self {
        Self {
            offset: 1,
            limit: 20,
            sheet: None,
        }
    }
}

fn preflight(format: &str, data: &[u8]) -> Result<(), String> {
    if data.is_empty() || data.len() > MAX_BYTES {
        return Err("文件为空或超过 32 MiB。".into());
    }
    if format == "pdf" {
        if !data.starts_with(b"%PDF-") {
            return Err("文件不是 PDF。".into());
        }
        Ok(())
    } else {
        package::check(format, data, false)
    }
}

pub fn validate(format: &str, data: &[u8]) -> Result<Value, String> {
    preflight(format, data)?;
    match format {
        "docx" => docx::validate(data),
        "pptx" => pptx::validate(data),
        "xlsx" => xlsx::validate(data),
        "pdf" => pdf::validate(data),
        _ => Err("不支持的文档格式。".into()),
    }
}

pub fn check_render_input(format: &str, data: &[u8]) -> Result<(), String> {
    if data.is_empty() || data.len() > MAX_BYTES {
        return Err("转换输入为空或超过 32 MiB。".into());
    }
    package::check(format, data, true)
}

pub fn read(format: &str, data: &[u8], options: &ReadOptions) -> Result<Value, String> {
    if options.offset == 0
        || !(1..=100).contains(&options.limit)
        || options.offset.checked_add(options.limit).is_none()
    {
        return Err("offset 必须从 1 开始，limit 范围为 1 到 100。".into());
    }
    preflight(format, data)?;
    match format {
        "docx" => docx::read(data, options),
        "pptx" => pptx::read(data, options),
        "xlsx" => xlsx::read(data, options),
        "pdf" => pdf::read(data, options),
        _ => Err("不支持的文档格式。".into()),
    }
}

pub fn create(format: &str, content: &Value) -> Result<Vec<u8>, String> {
    let result = match format {
        "docx" => docx::create(content),
        "pptx" => pptx::create(content),
        "xlsx" => xlsx::create(content),
        _ => return Err("新建文件支持 docx、pptx、xlsx。生成 PDF 请用 office_render。".into()),
    }?;
    validate(format, &result)?;
    Ok(result)
}

pub fn edit(
    format: &str,
    data: &[u8],
    operations: &[Value],
    sources: &[Vec<u8>],
) -> Result<Vec<u8>, String> {
    if operations.is_empty() || operations.len() > MAX_OPERATIONS {
        return Err("每次编辑需要 1 到 128 个操作。".into());
    }
    if !sources.is_empty() && format != "pdf" {
        return Err("只有合并 PDF 支持 sources。".into());
    }
    if sources.len() > 3
        || sources
            .iter()
            .fold(data.len(), |n, bytes| n.saturating_add(bytes.len()))
            > MAX_BYTES
    {
        return Err("最多追加三个 PDF，输入总量不能超过 32 MiB。".into());
    }
    preflight(format, data)?;
    for source in sources {
        preflight("pdf", source)?;
    }
    let result = match format {
        "docx" => docx::edit(data, operations),
        "pptx" => pptx::edit(data, operations),
        "xlsx" => xlsx::edit(data, operations),
        "pdf" => pdf::edit(data, operations, sources),
        _ => return Err("不支持的文档格式。".into()),
    }?;
    validate(format, &result)?;
    Ok(result)
}
