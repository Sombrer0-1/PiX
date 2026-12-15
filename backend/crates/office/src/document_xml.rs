//! Splice only the selected text or run properties into the original XML.

mod font;

use std::ops::Range;

use quick_xml::escape::escape;
use roxmltree::{Document, Node};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{ReadOptions, package};
pub(crate) use font::Font;

pub(crate) const W: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
pub(crate) const A: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
pub(crate) const P: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
pub(crate) use package::{R, REL};
pub(crate) const PREVIEW_BYTES: usize = 24 << 10;
// Later operations observe earlier changes and reparse their XML part.
pub(crate) const EDIT_BYTES: usize = 128 << 20;

pub(crate) fn parse(xml: &str) -> Result<Document<'_>, String> {
    package::parse_xml(xml, 250_000)
}

pub(crate) fn check_text(text: &str, max_chars: usize) -> Result<(), String> {
    if text.chars().count() > max_chars {
        return Err(format!("文本超过 {max_chars} 个字符。"));
    }
    if text
        .chars()
        .any(|c| (c < ' ' && c != '\n' && c != '\t') || matches!(c, '\u{fffe}' | '\u{ffff}'))
    {
        return Err("文本包含不支持的控制字符或 XML 字符。".into());
    }
    Ok(())
}

pub(crate) fn window(options: &ReadOptions, total: usize) -> Result<Range<usize>, String> {
    if options.sheet.is_some() || options.offset > total.max(1) {
        return Err(format!(
            "此格式不支持 sheet，offset 不得超出总条数 {total}。"
        ));
    }
    let start = options.offset - 1;
    Ok(start..total.min(start + options.limit))
}

/// A Word paragraph or a DrawingML text body (including table cells).
/// Never count text from an embedded text box twice.
pub(crate) fn blocks<'a>(root: Node<'a, 'a>) -> impl Iterator<Item = Node<'a, 'a>> {
    let word = root.tag_name().namespace() == Some(W);
    root.descendants().filter(move |n| {
        if word {
            n.has_tag_name((W, "p"))
        } else {
            n.has_tag_name((P, "txBody")) || n.has_tag_name((A, "txBody"))
        }
    })
}

fn segments<'a>(
    block: Node<'a, 'a>,
    namespace: &'static str,
) -> impl Iterator<Item = (Node<'a, 'a>, &'a str)> {
    let mut paragraph = false;
    block.descendants().filter_map(move |node| {
        if node.tag_name().namespace() != Some(namespace) {
            return None;
        }
        let text = match node.tag_name().name() {
            "t" => node.text()?,
            "tab"
                if node
                    .parent_element()
                    .is_some_and(|r| r.has_tag_name((namespace, "r"))) =>
            {
                "\t"
            }
            "br" | "cr" => "\n",
            "p" if namespace == A => {
                if !std::mem::replace(&mut paragraph, true) {
                    return None;
                }
                "\n"
            }
            _ => return None,
        };
        let owner = node
            .ancestors()
            .skip(1)
            .find(|n| n.tag_name() == block.tag_name());
        (owner == Some(block)).then_some((node, text))
    })
}

pub(crate) fn preview(
    block: Node<'_, '_>,
    index: usize,
    namespace: &'static str,
    budget: &mut usize,
) -> Value {
    let limit = (*budget).min(4096);
    let mut text = String::new();
    let mut truncated = false;
    for (_, value) in segments(block, namespace) {
        let available = limit - text.len();
        if value.len() > available {
            text.push_str(&value[..value.floor_char_boundary(available)]);
            truncated = true;
            break;
        }
        text.push_str(value);
    }
    *budget -= text.len();
    let mut item = json!({"index":index,"text":text});
    if truncated {
        item["truncated"] = true.into();
        if *budget < 4 {
            *budget = 0;
        }
    }
    item
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    ReplaceText { find: String, replace: String },
    SetFont(Font),
}

pub(crate) fn index(op: &Value, key: &str) -> Result<usize, String> {
    op.get(key)
        .and_then(Value::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .and_then(|v| v.checked_sub(1))
        .ok_or_else(|| format!("{key} 必须为正整数。"))
}

pub(crate) fn apply(
    xml: &str,
    op: &Value,
    namespace: &'static str,
    budget: &mut usize,
) -> Result<String, String> {
    *budget = budget
        .checked_sub(xml.len())
        .ok_or("累计编辑的 XML 超出限制，请分批编辑。")?;
    let key = if namespace == W { "paragraph" } else { "shape" };
    let position = index(op, key)?;
    let mut fields = op.clone();
    let args = fields.as_object_mut().ok_or("编辑操作应为对象。")?;
    args.remove(key);
    if namespace == A {
        args.remove("slide");
    }
    let action: Action =
        serde_json::from_value(fields).map_err(|e| format!("编辑操作无效，{e}"))?;
    let doc = parse(xml)?;
    let block = blocks(doc.root_element())
        .nth(position)
        .ok_or_else(|| format!("找不到 {key} {}。", position + 1))?;
    let edits = match action {
        Action::ReplaceText { find, replace } => replace_text(block, namespace, &find, &replace)?,
        Action::SetFont(font) => font.patches(block, namespace)?,
    };
    let mut result = String::with_capacity(xml.len());
    let mut cursor = 0;
    for (range, replacement) in edits {
        result.push_str(xml.get(cursor..range.start).ok_or("XML 编辑范围重叠。")?);
        result.push_str(&replacement);
        cursor = range.end;
    }
    result.push_str(&xml[cursor..]);
    Ok(result)
}

type Patches = Vec<(Range<usize>, String)>;

fn replace_text(
    block: Node<'_, '_>,
    namespace: &'static str,
    find: &str,
    replace: &str,
) -> Result<Patches, String> {
    check_text(find, 32_768)?;
    check_text(replace, 32_768)?;
    if find.is_empty() || find.contains(['\n', '\t']) || replace.contains(['\n', '\t']) {
        return Err("find 不能为空，查找与替换请使用不含制表符的单行文本。".into());
    }
    let text: String = segments(block, namespace).map(|(_, t)| t).collect();
    let start = text
        .find(find)
        .ok_or("在选定的段落或文本框内没有找到指定文本。")?;
    if text.rfind(find) != Some(start) {
        return Err("目标文本出现多次，请用较长的文本唯一定位。".into());
    }
    let end = start + find.len();
    let mut patches = Vec::new();
    let mut offset = 0;
    for (node, original) in segments(block, namespace) {
        let next = offset + original.len();
        if next > start && offset < end && !original.is_empty() {
            let prefix = &original[..start.saturating_sub(offset)];
            let suffix = &original[(end - offset).min(original.len())..];
            let insertion = if offset <= start { replace } else { "" };
            let value = format!("{prefix}{insertion}{suffix}");
            let source = node.document().input_text();
            let range = node.range();
            let mut raw = source[range.clone()].to_owned();
            let child = node.first_child().ok_or("缺少文本节点。")?;
            if !child.is_text() || child.next_sibling().is_some() {
                return Err("不支持编辑含混合 XML 内容的文本。".into());
            }
            // Adjacent text and CDATA are one logical roxmltree node, whose
            // byte range may cover only the first fragment.
            let inner = child.range().start - range.start;
            let close = raw.rfind("</").ok_or("缺少文本结束标签。")?;
            raw.replace_range(inner..close, &escape(&value));
            if namespace == W && (value.starts_with(' ') || value.ends_with(' ')) {
                if let Some(attr) =
                    node.attribute_node(("http://www.w3.org/XML/1998/namespace", "space"))
                {
                    let attr = attr.range();
                    raw.replace_range(
                        attr.start - range.start..attr.end - range.start,
                        r#"xml:space="preserve""#,
                    );
                } else {
                    raw.insert_str(inner - 1, r#" xml:space="preserve""#);
                }
            }
            patches.push((range, raw));
        }
        offset = next;
        if offset >= end {
            break;
        }
    }
    Ok(patches)
}
