use crate::ReadOptions;
use lopdf::{Document, LoadOptions, Object, ObjectId, dictionary};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

const MAX_STREAM: usize = 4 * 1024 * 1024;
const MAX_OBJECTS: usize = 200_000;
const MAX_PAGES: usize = 10_000;

fn load(data: &[u8]) -> Result<(Document, Vec<ObjectId>), String> {
    let mut doc = Document::load_mem_with_options(
        data,
        LoadOptions {
            strict: true,
            ..LoadOptions::with_max_decompressed_size(MAX_STREAM)
        },
    )
    .map_err(|error| format!("无法解析 PDF：{error}"))?;
    // When no password was supplied, the reader may return only the trailer.
    if doc.trailer.has(b"Encrypt") || doc.was_encrypted() {
        return Err("不支持加密 PDF".into());
    }
    if doc.objects.len() > MAX_OBJECTS {
        return Err("PDF 对象过多".into());
    }
    let count = doc
        .catalog()
        .and_then(|catalog| catalog.get_deref(b"Pages", &doc))
        .and_then(Object::as_dict)
        .and_then(|root| root.get_deref(b"Count", &doc))
        .and_then(Object::as_i64)
        .map_err(|_| "PDF 缺少有效页树")?;
    let pages: Vec<_> = doc.page_iter().take(MAX_PAGES + 1).collect();
    if pages.is_empty() || pages.len() > MAX_PAGES || count != pages.len() as i64 {
        return Err(format!("PDF 页数不一致或超出 1 到 {MAX_PAGES} 的范围"));
    }
    let mut seen = HashSet::new();
    for id in &pages {
        let page = doc.get_dictionary(*id).map_err(|_| "PDF 页面不存在")?;
        if !seen.insert(*id) || !page.has_type(b"Page") || !page.has(b"Parent") {
            return Err("PDF 页面重复或结构无效".into());
        }
    }
    // A dangling reference could otherwise alias an object from a different source.
    let refs = doc.traverse_objects(|_| {});
    if refs.iter().any(|id| !doc.has_object(*id)) {
        return Err("PDF 包含无效的对象引用".into());
    }
    Ok((doc, pages))
}

pub(crate) fn validate(data: &[u8]) -> Result<Value, String> {
    let (doc, pages) = load(data)?;
    Ok(json!({"page_count": pages.len(), "version": doc.version}))
}

pub(crate) fn read(data: &[u8], options: &ReadOptions) -> Result<Value, String> {
    let (doc, ids) = load(data)?;
    if options.sheet.is_some() || !(1..=ids.len()).contains(&options.offset) || options.limit == 0 {
        return Err("PDF 需要有效的起始页和正数 limit，不支持 sheet 参数".into());
    }
    let mut pages = Vec::new();
    let mut remaining = 64 * 1024;
    for page in (options.offset..=ids.len()).take(options.limit) {
        if remaining == 0 {
            break;
        }
        let text = doc
            .extract_text_with_limit(&[page as u32], MAX_STREAM)
            .map_err(|error| format!("无法提取 PDF 第 {page} 页文字：{error}"))?;
        let text = text.trim_end();
        let end = text.floor_char_boundary(remaining.min(text.len()));
        pages.push(json!({"page": page, "text": &text[..end], "truncated": end < text.len()}));
        remaining -= end;
    }
    Ok(json!({"page_count": ids.len(), "pages": pages}))
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Operation {
    SelectPages { pages: Vec<usize> },
    Merge {},
}

fn append(out: &mut Document, order: &mut Vec<ObjectId>, bytes: &[u8]) -> Result<(), String> {
    let (mut src, pages) = load(bytes)?;
    let catalog = src.catalog().map_err(|_| "PDF 缺少文档目录")?;
    if catalog.has(b"AcroForm") || catalog.has(b"Perms") {
        return Err("暂不支持拆分或合并带表单、签名的 PDF".into());
    }
    if out.objects.len() + src.objects.len() > MAX_OBJECTS || order.len() + pages.len() > MAX_PAGES
    {
        return Err("合并后 PDF 页数或对象过多".into());
    }
    src.renumber_objects_with(out.max_id + 1);
    order.extend(src.page_iter());
    out.max_id = src.max_id;
    out.objects.extend(src.objects);
    Ok(())
}

// Flatten only the inherited page attributes. Keep large shared resource dictionaries
// indirect so selecting many pages doesn't make a copy of every font for every page.
fn reparent(doc: &mut Document, id: ObjectId, root: ObjectId) -> lopdf::Result<()> {
    let mut ancestor = doc.get_dictionary(id)?.get(b"Parent")?.as_reference()?;
    for _ in 0..64 {
        let parent = doc.get_dictionary(ancestor)?;
        if !parent.has_type(b"Pages") {
            return Err(lopdf::Error::Syntax("invalid page parent".into()));
        }
        let next = parent
            .get(b"Parent")
            .ok()
            .map(Object::as_reference)
            .transpose()?;
        for key in ["Resources", "MediaBox", "CropBox", "Rotate"] {
            let name = key.as_bytes();
            if doc.get_dictionary(id)?.has(name) || !doc.get_dictionary(ancestor)?.has(name) {
                continue;
            }
            let value = doc.get_dictionary(ancestor)?.get(name)?.clone();
            let value = match value {
                Object::Reference(_) | Object::Integer(_) => value,
                _ => {
                    let reference = doc.try_add_object(value)?;
                    doc.get_dictionary_mut(ancestor)?.set(key, reference);
                    Object::Reference(reference)
                }
            };
            doc.get_dictionary_mut(id)?.set(key, value);
        }
        let Some(next) = next else {
            let page = doc.get_dictionary_mut(id)?;
            page.get(b"MediaBox")?;
            page.set("Parent", root);
            return Ok(());
        };
        ancestor = next;
    }
    Err(lopdf::Error::RecursionLimit)
}

pub(crate) fn edit(
    data: &[u8],
    operations: &[Value],
    sources: &[Vec<u8>],
) -> Result<Vec<u8>, String> {
    let mut out = Document::with_version("1.7");
    let mut order = Vec::new();
    append(&mut out, &mut order, data)?;
    let mut merged = false;
    for operation in operations {
        match Operation::deserialize(operation).map_err(|e| format!("无效的 PDF 操作：{e}"))?
        {
            Operation::SelectPages { pages } => {
                if pages.is_empty() || pages.len() > order.len() {
                    return Err("请选择有效的 PDF 页码".into());
                }
                let mut selected = Vec::with_capacity(pages.len());
                let mut seen = HashSet::new();
                for number in pages {
                    if !(1..=order.len()).contains(&number) || !seen.insert(number) {
                        return Err(format!("PDF 页码 {number} 重复或越界"));
                    }
                    selected.push(order[number - 1]);
                }
                order = selected;
            }
            Operation::Merge {} => {
                if merged || sources.is_empty() {
                    return Err("merge 需要 sources，且只能执行一次".into());
                }
                for source in sources {
                    append(&mut out, &mut order, source)?;
                }
                merged = true;
            }
        }
    }
    if !merged && !sources.is_empty() {
        return Err("指定 sources 时需要执行 merge".into());
    }
    let root = out.new_object_id();
    for id in &order {
        reparent(&mut out, *id, root).map_err(|e| format!("无效的 PDF 页面属性：{e}"))?;
    }
    let count = order.len();
    let kids: Vec<_> = order.into_iter().map(Object::Reference).collect();
    out.set_object(
        root,
        dictionary! {"Type"=>"Pages", "Kids"=>kids, "Count"=>count as u32},
    );
    let catalog = out.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>root});
    out.trailer.set("Root", catalog);
    out.prune_objects();
    // A link to an omitted page can pull that page (and its original tree) back in.
    if out
        .objects
        .values()
        .filter(|o| matches!(o.type_name(), Ok(b"Page")))
        .count()
        != count
    {
        return Err("选中页面仍引用未选页面，无法安全拆分".into());
    }
    out.renumber_objects();
    let mut bytes = Vec::new();
    out.save_to(&mut bytes)
        .map_err(|e| format!("写入 PDF 失败：{e}"))?;
    Ok(bytes)
}
