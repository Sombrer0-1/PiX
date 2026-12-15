use std::collections::BTreeMap;
use std::io::Cursor;

use docx_rs::{
    AlignmentType, BreakType, Docx, LineSpacing, Paragraph, Run, RunFonts, Style, StyleType,
};
use roxmltree::Document;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::document_xml::{self as xml, Font, W};
use crate::{ReadOptions, package};

const MAIN: &str = "word/document.xml";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Content {
    paragraphs: Vec<Value>,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ParagraphInput {
    text: String,
    #[serde(default)]
    style: ParagraphStyle,
    align: Option<String>,
    #[serde(default)]
    page_break_before: bool,
    #[serde(flatten)]
    format: Font,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ParagraphStyle {
    #[default]
    Normal,
    Title,
    Heading1,
    Heading2,
    Heading3,
}

fn paragraph(input: ParagraphInput) -> Result<Paragraph, String> {
    let format = input.format;
    format.validate()?;
    xml::check_text(&input.text, 32_768)?;
    let style = match input.style {
        ParagraphStyle::Normal => "Normal",
        ParagraphStyle::Title => "Title",
        ParagraphStyle::Heading1 => "Heading1",
        ParagraphStyle::Heading2 => "Heading2",
        ParagraphStyle::Heading3 => "Heading3",
    };
    let mut p = Paragraph::new().style(style);
    if style != "Normal" {
        p = p.keep_next(true);
    }
    if input.page_break_before {
        p = p.page_break_before(true);
    }
    if let Some(align) = input.align {
        p = p.align(match align.as_str() {
            "left" => AlignmentType::Left,
            "center" => AlignmentType::Center,
            "right" => AlignmentType::Right,
            "justify" => AlignmentType::Both,
            _ => return Err("align 仅支持 left、center、right、justify。".into()),
        });
    }
    let mut run = Run::new();
    if let Some(name) = format.font {
        run = run.fonts(
            RunFonts::new()
                .ascii(&name)
                .hi_ansi(&name)
                .east_asia(&name)
                .cs(&name),
        );
    }
    if let Some(size) = format.size {
        run = run.size(usize::from(size) * 2);
    }
    if let Some(bold) = format.bold {
        run = if bold { run.bold() } else { run.disable_bold() };
    }
    if let Some(italic) = format.italic {
        run = if italic {
            run.italic()
        } else {
            run.disable_italic()
        };
    }
    if let Some(color) = format.color {
        run = run.color(color);
    }
    // docx-rs strips line feeds in Run::add_text. Emit semantic line breaks
    // and tabs so Word and office_read agree on the contents.
    for fragment in input.text.split_inclusive(['\n', '\t']) {
        let text = fragment.trim_end_matches(['\n', '\t']);
        if !text.is_empty() {
            run = run.add_text(text);
        }
        if fragment.ends_with('\n') {
            run = run.add_break(BreakType::TextWrapping);
        } else if fragment.ends_with('\t') {
            run = run.add_tab();
        }
    }
    Ok(p.add_run(run))
}

pub(crate) fn create(content: &Value) -> Result<Vec<u8>, String> {
    if !content.is_object() {
        return Err("DOCX content 必须是包含 paragraphs 的对象。".into());
    }
    let input = Content::deserialize(content).map_err(|e| format!("DOCX 参数无效，{e}"))?;
    if !(1..=2000).contains(&input.paragraphs.len()) {
        return Err("paragraphs 需要 1 到 2000 个段落。".into());
    }
    let mut doc = Docx::new()
        .default_size(22)
        .default_line_spacing(LineSpacing::new().line(320).after(120))
        .add_style(
            Style::new("Title", StyleType::Paragraph)
                .name("Title")
                .based_on("Normal")
                .next("Normal")
                .size(50)
                .bold()
                .color("163A55"),
        );
    for (level, size) in [36, 30, 26].into_iter().enumerate() {
        let n = level + 1;
        doc = doc.add_style(
            Style::new(format!("Heading{n}"), StyleType::Paragraph)
                .name(format!("heading {n}"))
                .based_on("Normal")
                .next("Normal")
                .size(size)
                .bold()
                .color("185B77")
                .outline_lvl(level)
                .line_spacing(LineSpacing::new().before(240).after(100)),
        );
    }
    let mut bytes = 0;
    let mut breaks = 0;
    for (index, value) in input.paragraphs.into_iter().enumerate() {
        let spec: ParagraphInput = match value {
            Value::String(text) => ParagraphInput {
                text,
                ..Default::default()
            },
            Value::Object(_) => serde_json::from_value(value)
                .map_err(|e| format!("段落 {} 参数无效，{e}", index + 1))?,
            _ => return Err("段落必须是字符串或包含 text 的对象。".into()),
        };
        bytes += spec.text.len();
        breaks += spec.text.matches(['\n', '\t']).count();
        if bytes > 1 << 20 || breaks > 16_384 {
            return Err("DOCX 文本超过 1 MiB 或换行符、制表符过多。".into());
        }
        doc = doc.add_paragraph(paragraph(spec)?);
    }
    let mut bytes = Cursor::new(Vec::new());
    doc.build()
        .pack(&mut bytes)
        .map_err(|e| format!("DOCX 写入失败，{e}"))?;
    Ok(bytes.into_inner())
}

fn document(xml: &str) -> Result<Document<'_>, String> {
    let doc = xml::parse(xml)?;
    let root = doc.root_element();
    if !root.has_tag_name((W, "document"))
        || root
            .children()
            .filter(|n| n.has_tag_name((W, "body")))
            .count()
            != 1
    {
        return Err("DOCX 主部件缺少有效的 document 或 body。".into());
    }
    Ok(doc)
}

pub(crate) fn read(data: &[u8], options: &ReadOptions) -> Result<Value, String> {
    let xml = package::text(&mut package::open(data)?, MAIN)?;
    let doc = document(&xml)?;
    let blocks: Vec<_> = xml::blocks(doc.root_element()).collect();
    let mut budget = xml::PREVIEW_BYTES;
    let mut paragraphs = Vec::new();
    for i in xml::window(options, blocks.len())? {
        if budget == 0 {
            break;
        }
        let node = blocks[i];
        let mut item = xml::preview(node, i + 1, W, &mut budget);
        if let Some(style) = node
            .children()
            .find(|n| n.has_tag_name((W, "pPr")))
            .and_then(|p| p.children().find(|n| n.has_tag_name((W, "pStyle"))))
            .and_then(|s| s.attribute((W, "val")))
        {
            item["style"] = style.chars().take(80).collect::<String>().into();
        }
        paragraphs.push(item);
    }
    Ok(json!({"paragraph_count":blocks.len(), "paragraphs":paragraphs}))
}

pub(crate) fn edit(data: &[u8], operations: &[Value]) -> Result<Vec<u8>, String> {
    let mut archive = package::open(data)?;
    let mut text = package::text(&mut archive, MAIN)?;
    document(&text)?;
    let mut budget = xml::EDIT_BYTES;
    for op in operations {
        text = xml::apply(&text, op, W, &mut budget)?;
    }
    package::rewrite(archive, BTreeMap::from([(MAIN.into(), text.into_bytes())]))
}

pub(crate) fn validate(data: &[u8]) -> Result<Value, String> {
    let mut archive = package::open(data)?;
    let xml = package::text(&mut archive, MAIN)?;
    let doc = document(&xml)?;
    let paragraphs = xml::blocks(doc.root_element()).count();
    let tables = doc
        .descendants()
        .filter(|n| n.has_tag_name((W, "tbl")))
        .count();
    Ok(json!({"paragraph_count":paragraphs,"table_count":tables}))
}
