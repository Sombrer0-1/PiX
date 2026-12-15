//! Common preflight for OOXML. No archive member is extracted to a filesystem path.
use std::collections::{BTreeMap, HashSet};
use std::io::{self, Cursor, Read, Write};

use quick_xml::{Reader, events::Event};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

pub(crate) type Archive<'a> = ZipArchive<Cursor<&'a [u8]>>;
const MAX_PARTS: usize = 2000;
const EXPANDED: u64 = 64 << 20;
const BAD_ZIP: &str = "Office 压缩包损坏、已加密或压缩格式不受支持。";
const BAD_XML: &str = "Office 内部 XML 无效或结构过于复杂。";
pub(crate) const R: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
pub(crate) const REL: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT: &str = "http://schemas.openxmlformats.org/package/2006/content-types";

pub(crate) fn open(data: &[u8]) -> Result<Archive<'_>, String> {
    ZipArchive::new(Cursor::new(data)).map_err(|_| BAD_ZIP.into())
}

pub(crate) fn parse_xml(xml: &str, limit: u32) -> Result<roxmltree::Document<'_>, String> {
    // roxmltree reserves capacity for '<' and '=' before applying its node limit.
    let budget = (limit as usize).saturating_mul(3);
    if xml.len() > 24 << 20
        || xml.len() > budget
            && xml
                .bytes()
                .filter(|b| matches!(b, b'<' | b'='))
                .take(budget + 1)
                .count()
                > budget
    {
        return Err(BAD_XML.into());
    }
    roxmltree::Document::parse_with_options(
        xml,
        roxmltree::ParsingOptions {
            allow_dtd: false,
            nodes_limit: limit,
            entity_resolver: None,
        },
    )
    .map_err(|_| BAD_XML.to_owned())
}

pub(crate) fn text(z: &mut Archive<'_>, name: &str) -> Result<String, String> {
    let mut file = z.by_name(name).map_err(|_| "文档中缺少需要的部件。")?;
    let mut text = String::new();
    file.read_to_string(&mut text).map_err(|_| BAD_XML)?;
    Ok(text)
}

pub(crate) fn rewrite(
    mut z: Archive<'_>,
    mut replacements: BTreeMap<String, Vec<u8>>,
) -> Result<Vec<u8>, String> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let mut size = 0u64;
    for i in 0..z.len() {
        let part = z.by_index_raw(i).map_err(|_| BAD_ZIP)?;
        let replacement = replacements.remove(part.name());
        size += replacement.as_ref().map_or(part.size(), |b| b.len() as u64);
        if size > EXPANDED {
            return Err("修改后文档展开超过 64 MiB。".into());
        }
        if let Some(body) = replacement {
            writer
                .start_file(part.name(), SimpleFileOptions::default())
                .map_err(|_| BAD_ZIP)?;
            writer.write_all(&body).map_err(|_| BAD_ZIP)?;
        } else {
            writer.raw_copy_file(part).map_err(|_| BAD_ZIP)?;
        }
    }
    if !replacements.is_empty() {
        return Err("要修改的部件不存在。".into());
    }
    Ok(writer.finish().map_err(|_| BAD_ZIP)?.into_inner())
}

// Bound the directory before zip allocates its metadata index. These small, single-disk
// packages do not need a ZIP64 directory. zip collapses duplicate names in its index.
fn member_count(bytes: &[u8]) -> Result<usize, String> {
    let tail = &bytes[bytes.len().saturating_sub(65535 + 22)..];
    let end = tail
        .windows(4)
        .rposition(|w| w == b"PK\x05\x06")
        .ok_or(BAD_ZIP)?;
    let footer = tail.get(end..).filter(|f| f.len() >= 22).ok_or(BAD_ZIP)?;
    let n = u16::from_le_bytes([footer[10], footer[11]]) as usize;
    if n > MAX_PARTS {
        return Err("Office 压缩包成员超过 2,000 个或使用了 ZIP64 目录。".into());
    }
    if !bytes.starts_with(b"PK\x03\x04")
        || footer[4..8] != [0; 4]
        || footer[8..10] != footer[10..12]
        || 22 + u16::from_le_bytes([footer[20], footer[21]]) as usize != footer.len()
        || end >= 20 && tail[end - 20..].starts_with(b"PK\x06\x07")
    {
        return Err(BAD_ZIP.into());
    }
    Ok(n)
}

fn manifest(archive: &mut Archive<'_>, main: &str, content_type: &str) -> Result<(), String> {
    let xml = text(archive, "[Content_Types].xml")?;
    let doc = parse_xml(&xml, 250_000)?;
    let root = doc.root_element();
    let path = format!("/{main}");
    let mut types = root
        .children()
        .filter(|n| n.has_tag_name((CT, "Override")) && n.attribute("PartName") == Some(&path));
    if !root.has_tag_name((CT, "Types"))
        || types.next().and_then(|n| n.attribute("ContentType")) != Some(content_type)
        || types.next().is_some()
    {
        return Err("Office 文档的主部件类型与扩展名不符。".into());
    }
    let rels = text(archive, "_rels/.rels")?;
    let doc = parse_xml(&rels, 250_000)?;
    let root = doc.root_element();
    let kind = format!("{R}/officeDocument");
    let mut links = root
        .children()
        .filter(|n| n.has_tag_name((REL, "Relationship")) && n.attribute("Type") == Some(&kind));
    let target = links
        .next()
        .filter(|n| n.attribute("TargetMode").unwrap_or("Internal") == "Internal")
        .and_then(|n| n.attribute("Target"));
    if !root.has_tag_name((REL, "Relationships"))
        || links.next().is_some()
        || !target.is_some_and(|t| t == main || t == path || t.strip_prefix("./") == Some(main))
    {
        return Err("Office 文档缺少指向主部件的有效关系。".into());
    }
    Ok(())
}

fn xml(bytes: &[u8], name: &str, render: bool) -> Result<(), String> {
    let mut reader = Reader::from_reader(bytes);
    let mut depth = 0usize;
    let mut roots = 0;
    loop {
        let event = reader.read_event().map_err(|_| BAD_XML)?;
        match &event {
            Event::Start(tag) | Event::Empty(tag) => {
                if depth == 0 {
                    roots += 1;
                }
                if matches!(event, Event::Start(_)) {
                    depth += 1;
                }
                if depth > 128 || roots > 1 {
                    return Err(BAD_XML.into());
                }
                if name == "[Content_Types].xml" || render && name.ends_with(".rels") {
                    for attr in tag.attributes() {
                        let attr = attr.map_err(|_| BAD_XML)?;
                        let value = attr
                            .decoded_and_normalized_value(
                                quick_xml::XmlVersion::Implicit1_0,
                                reader.decoder(),
                            )
                            .map_err(|_| BAD_XML)?;
                        if attr.key.local_name().as_ref() == b"ContentType" {
                            let ty = value.to_ascii_lowercase();
                            if ty.contains("macroenabled") || ty.contains("vbaproject") {
                                return Err("不支持带宏的 Office 文件。".into());
                            }
                        }
                        if render
                            && attr.key.local_name().as_ref() == b"TargetMode"
                            && value.eq_ignore_ascii_case("external")
                        {
                            return Err("文档含外部关系，请先移除外部链接再转换。".into());
                        }
                    }
                }
            }
            Event::End(_) => depth = depth.checked_sub(1).ok_or(BAD_XML)?,
            Event::DocType(_) => return Err("拒绝含 DTD 的 Office 文档。".into()),
            Event::Text(t) if depth == 0 && !t.trim_ascii().is_empty() => {
                return Err(BAD_XML.into());
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if depth != 0 || roots != 1 {
        return Err(BAD_XML.into());
    }
    Ok(())
}

pub(crate) fn check(format: &str, data: &[u8], render: bool) -> Result<(), String> {
    let (main, content_type) = match format {
        "docx" => (
            "word/document.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
        ),
        "pptx" => (
            "ppt/presentation.xml",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
        ),
        "xlsx" => (
            "xl/workbook.xml",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
        ),
        _ => return Err("不支持这种 Office 格式。".into()),
    };
    let count = member_count(data)?;
    let mut archive = open(data)?;
    if archive.len() != count || archive.has_overlapping_files().map_err(|_| BAD_ZIP)? {
        return Err(BAD_ZIP.into());
    }
    let mut names = HashSet::new();
    let mut remaining = EXPANDED;
    for i in 0..count {
        let mut part = archive.by_index(i).map_err(|_| BAD_ZIP)?;
        let path = part.name().to_owned();
        let lower = path.to_ascii_lowercase();
        if part.enclosed_name().is_none()
            || part.is_symlink()
            || part.encrypted()
            || path.contains(['\\', ':', '\0'])
            || path
                .trim_end_matches('/')
                .split('/')
                .any(|p| matches!(p, "" | "." | ".."))
            || !names.insert(lower.clone())
        {
            return Err("压缩包包含异常路径、链接或重复部件。".into());
        }
        if lower.ends_with("vbaproject.bin")
            || lower.contains("/activex/")
            || lower.starts_with("_xmlsignatures/")
        {
            return Err("不支持含宏、ActiveX 或数字签名的文档。".into());
        }
        let size = part.size();
        if size > remaining {
            return Err("文档展开超过 64 MiB。".into());
        }
        // Read through EOF for the CRC and declared-length checks, including binary parts.
        let mut limited = (&mut part).take(size + 1);
        if lower.ends_with(".xml") || lower.ends_with(".rels") {
            let mut bytes = Vec::with_capacity(size as usize + 1);
            limited.read_to_end(&mut bytes).map_err(|_| BAD_ZIP)?;
            if bytes.len() as u64 != size {
                return Err(BAD_ZIP.into());
            }
            xml(&bytes, &path, render)?;
        } else if io::copy(&mut limited, &mut io::sink()).map_err(|_| BAD_ZIP)? != size {
            return Err(BAD_ZIP.into());
        }
        remaining -= size;
    }
    if archive.by_name(main).is_err() {
        return Err("文档扩展名与内容不符或缺少核心部件。".into());
    }
    manifest(&mut archive, main, content_type)
}
