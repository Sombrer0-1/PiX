mod create;

use std::collections::{BTreeMap, HashMap, HashSet};

use roxmltree::Document;
use serde_json::{Value, json};

use crate::document_xml::{self as xml, A, P, R, REL};
use crate::{ReadOptions, package};

pub(crate) use create::create;

const MAIN: &str = "ppt/presentation.xml";

// Presentation order is defined by the relationship IDs in sldIdLst, not by
// ZIP order or the numeric suffix in a slide filename.
fn slides(archive: &mut package::Archive<'_>) -> Result<Vec<String>, String> {
    let main_xml = package::text(archive, MAIN)?;
    let rel_xml = package::text(archive, "ppt/_rels/presentation.xml.rels")?;
    let presentation = xml::parse(&main_xml)?;
    let relationships = xml::parse(&rel_xml)?;
    let root = presentation.root_element();
    let rels = relationships.root_element();
    if !root.has_tag_name((P, "presentation")) || !rels.has_tag_name((REL, "Relationships")) {
        return Err("PPTX 主部件或关系表无效。".into());
    }
    let mut targets = HashMap::new();
    for rel in rels
        .children()
        .filter(|n| n.has_tag_name((REL, "Relationship")))
    {
        let id = rel.attribute("Id").ok_or("幻灯片关系缺少 Id。")?;
        if id.is_empty() || targets.insert(id, rel).is_some() {
            return Err("幻灯片关系 Id 为空或重复。".into());
        }
    }
    let list = root
        .children()
        .find(|n| n.has_tag_name((P, "sldIdLst")))
        .ok_or("PPTX 缺少幻灯片列表。")?;
    let slide_type = format!("{R}/slide");
    let mut names = HashSet::new();
    let mut ids = HashSet::new();
    let mut paths = Vec::new();
    for item in list.children().filter(|n| n.has_tag_name((P, "sldId"))) {
        let id = item
            .attribute("id")
            .and_then(|x| x.parse::<u32>().ok())
            .ok_or("幻灯片编号无效。")?;
        let rel = item
            .attribute((R, "id"))
            .and_then(|id| targets.get(id))
            .filter(|r| {
                r.attribute("Type") == Some(slide_type.as_str())
                    && r.attribute("TargetMode").unwrap_or("Internal") == "Internal"
            })
            .ok_or("未找到对应的内部幻灯片关系。")?;
        let target = rel.attribute("Target").ok_or("幻灯片关系缺少 Target。")?;
        let path = match target.strip_prefix('/') {
            Some(path) => path.to_owned(),
            None => format!("ppt/{}", target.strip_prefix("./").unwrap_or(target)),
        };
        if !path.starts_with("ppt/slides/")
            || !path.ends_with(".xml")
            || !ids.insert(id)
            || !names.insert(path.clone())
            || archive.by_name(&path).is_err()
        {
            return Err("幻灯片编号重复，或幻灯片部件缺失、路径无效。".into());
        }
        paths.push(path);
    }
    if paths.is_empty() {
        return Err("演示文稿中没有幻灯片。".into());
    }
    Ok(paths)
}

fn slide(xml: &str) -> Result<Document<'_>, String> {
    let doc = xml::parse(xml)?;
    let root = doc.root_element();
    if !root.has_tag_name((P, "sld"))
        || !root.children().any(|n| {
            n.has_tag_name((P, "cSld")) && n.children().any(|c| c.has_tag_name((P, "spTree")))
        })
    {
        return Err("幻灯片部件缺少有效的 sld、cSld 或 spTree。".into());
    }
    Ok(doc)
}

pub(crate) fn read(data: &[u8], options: &ReadOptions) -> Result<Value, String> {
    let mut archive = package::open(data)?;
    let paths = slides(&mut archive)?;
    let mut result = Vec::new();
    let mut budget = xml::PREVIEW_BYTES;
    let mut remaining_shapes = 256;
    for i in xml::window(options, paths.len())? {
        if budget == 0 || remaining_shapes == 0 {
            break;
        }
        let text = package::text(&mut archive, &paths[i])?;
        let doc = slide(&text)?;
        let mut shapes = Vec::new();
        let mut count = 0;
        for block in xml::blocks(doc.root_element()) {
            count += 1;
            if budget > 0 && remaining_shapes > 0 {
                shapes.push(xml::preview(block, count, A, &mut budget));
                remaining_shapes -= 1;
            }
        }
        result.push(json!({"index":i+1, "shape_count":count, "shapes":shapes}));
    }
    Ok(json!({"slide_count":paths.len(), "slides":result}))
}

pub(crate) fn edit(data: &[u8], operations: &[Value]) -> Result<Vec<u8>, String> {
    let mut archive = package::open(data)?;
    let paths = slides(&mut archive)?;
    let mut grouped = BTreeMap::<&str, Vec<&Value>>::new();
    for op in operations {
        let i = xml::index(op, "slide")?;
        let path = paths.get(i).ok_or("slide 超出幻灯片范围。")?;
        grouped.entry(path).or_default().push(op);
    }
    let mut replacements = BTreeMap::new();
    let mut budget = xml::EDIT_BYTES;
    let mut bytes = 0;
    for (path, ops) in grouped {
        let mut text = package::text(&mut archive, path)?;
        slide(&text)?;
        for op in ops {
            text = xml::apply(&text, op, A, &mut budget)?;
        }
        bytes += text.len();
        if bytes > 64 << 20 {
            return Err("修改后幻灯片展开超过 64 MiB。".into());
        }
        replacements.insert(path.into(), text.into_bytes());
    }
    package::rewrite(archive, replacements)
}

pub(crate) fn validate(data: &[u8]) -> Result<Value, String> {
    let mut archive = package::open(data)?;
    let paths = slides(&mut archive)?;
    let mut count = 0;
    for path in &paths {
        let text = package::text(&mut archive, path)?;
        count += xml::blocks(slide(&text)?.root_element()).count();
    }
    Ok(json!({"slide_count":paths.len(), "shape_count":count}))
}
