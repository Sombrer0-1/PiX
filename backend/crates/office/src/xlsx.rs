//! Generate new workbooks with umya. Read existing packages directly so that edits can
//! preserve charts, styles and unrelated parts that a full workbook rewrite may drop.
mod edit;

use crate::{ReadOptions, package};
use package::Archive;
use roxmltree::{Document, Node};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use umya_spreadsheet::{
    helper::coordinate::coordinate_from_index, new_file, writer::xlsx::write_writer,
};

pub(crate) use edit::edit;

const MAIN: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MAX_ROW: u32 = 1_048_576;
const MAX_COL: u32 = 16_384;
const MAX_CELLS: usize = 100_000;

fn parse(xml: &str) -> Result<Document<'_>, String> {
    package::parse_xml(xml, 800_000)
}

struct Sheet {
    name: String,
    path: String,
}

struct Workbook {
    sheets: Vec<Sheet>,
    shared: Vec<String>,
}

fn check_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty()
        || name.encode_utf16().count() > 31
        || name.contains(['[', ']', ':', '*', '?', '/', '\\'])
        || name.starts_with('\'')
        || name.ends_with('\'')
        || name.chars().any(char::is_control)
    {
        return Err("无效的工作表名，请使用 1 到 31 个合法字符".into());
    }
    Ok(())
}

fn rich_text(node: Node<'_, '_>) -> String {
    node.descendants()
        .filter(|n| {
            n.has_tag_name((MAIN, "t"))
                && n.parent()
                    .is_some_and(|p| p == node || p.has_tag_name((MAIN, "r")))
        })
        .filter_map(|n| n.text())
        .collect()
}

impl Workbook {
    fn open(z: &mut Archive<'_>) -> Result<Self, String> {
        let rels = package::text(z, "xl/_rels/workbook.xml.rels")?;
        let rels = parse(&rels)?;
        let mut parts = HashMap::new();
        let mut shared = None;
        for rel in rels
            .root_element()
            .children()
            .filter(|n| n.has_tag_name("Relationship"))
        {
            let kind = rel.attribute("Type").unwrap_or("").rsplit('/').next();
            if !matches!(kind, Some("worksheet" | "sharedStrings")) {
                continue;
            }
            let target = rel.attribute("Target").ok_or("工作簿缺少目标路径")?;
            let path = match target.strip_prefix('/') {
                Some(path) => path.to_owned(),
                None => format!("xl/{target}"),
            };
            if rel.attribute("TargetMode") == Some("External") || !path.starts_with("xl/") {
                return Err("不支持外部工作表".into());
            }
            if kind == Some("sharedStrings") {
                if shared.is_some() {
                    return Err("工作簿包含重复的共享字符串关系".into());
                }
                let xml = package::text(z, &path)?;
                let doc = parse(&xml)?;
                if !doc.root_element().has_tag_name((MAIN, "sst")) {
                    return Err("共享字符串表无效".into());
                }
                shared = Some(
                    doc.root_element()
                        .children()
                        .filter(|n| n.has_tag_name((MAIN, "si")))
                        .map(rich_text)
                        .collect(),
                );
            } else {
                let id = rel.attribute("Id").ok_or("工作表缺少关系 ID")?;
                if parts.insert(id, path).is_some() {
                    return Err("工作表关系 ID 重复".into());
                }
            }
        }
        let xml = package::text(z, "xl/workbook.xml")?;
        let doc = parse(&xml)?;
        let root = doc.root_element();
        if !root.has_tag_name((MAIN, "workbook")) {
            return Err("XLSX 工作簿结构无效".into());
        }
        let mut sheets = Vec::new();
        let mut names = HashSet::new();
        let mut paths = HashSet::new();
        for sheet in root
            .children()
            .filter(|n| n.has_tag_name((MAIN, "sheets")))
            .flat_map(|n| n.children())
            .filter(|n| n.has_tag_name((MAIN, "sheet")))
        {
            let name = sheet.attribute("name").ok_or("工作表缺少名称")?;
            check_name(name)?;
            let id = sheet.attribute((REL, "id")).ok_or("工作表缺少关系 ID")?;
            let path = parts
                .remove(id)
                .ok_or("工作表关系无效或工作表类型不受支持")?;
            if !names.insert(name.to_lowercase()) || !paths.insert(path.clone()) {
                return Err("工作表名称或目标路径重复".into());
            }
            sheets.push(Sheet {
                name: name.to_owned(),
                path,
            });
        }
        if sheets.is_empty() {
            return Err("工作簿中没有工作表".into());
        }
        Ok(Self {
            sheets,
            shared: shared.unwrap_or_default(),
        })
    }

    fn sheet(&self, name: Option<&str>) -> Result<&Sheet, String> {
        match name {
            Some(name) => self
                .sheets
                .iter()
                .find(|s| s.name == name)
                .ok_or_else(|| format!("找不到工作表 {name}")),
            None => Ok(&self.sheets[0]),
        }
    }

    fn names(&self) -> Vec<&str> {
        self.sheets.iter().map(|s| s.name.as_str()).collect()
    }
}

// A1 references are bounded before conversion. Never allocate a rectangular grid
// from a sparsely populated sheet's dimensions.
fn position(cell: &str) -> Result<(u32, u32), String> {
    let invalid = "单元格坐标应在 A1 到 XFD1048576 之间";
    let split = cell.bytes().take_while(u8::is_ascii_alphabetic).count();
    let (letters, digits) = cell.split_at(split);
    if !(1..=3).contains(&split)
        || digits.starts_with('0')
        || !digits.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(invalid.into());
    }
    let row = digits.parse::<u32>().map_err(|_| invalid)?;
    let col = letters.bytes().fold(0, |v, b| {
        v * 26 + u32::from(b.to_ascii_uppercase() - b'A' + 1)
    });
    if row > MAX_ROW || col > MAX_COL {
        return Err(invalid.into());
    }
    Ok((row, col))
}

struct Row<'a> {
    node: Node<'a, 'a>,
    cells: BTreeMap<u32, Node<'a, 'a>>,
}

struct Grid<'a> {
    node: Node<'a, 'a>,
    rows: BTreeMap<u32, Row<'a>>,
}

impl<'a> Grid<'a> {
    fn parse(root: Node<'a, 'a>) -> Result<Self, String> {
        if !root.has_tag_name((MAIN, "worksheet")) {
            return Err("工作表 XML 根元素无效".into());
        }
        let mut sheets = root
            .children()
            .filter(|n| n.has_tag_name((MAIN, "sheetData")));
        let node = sheets.next().ok_or("缺少工作表数据")?;
        if sheets.next().is_some() {
            return Err("工作表包含重复的数据区域".into());
        }
        let mut rows = BTreeMap::new();
        let mut last_row = 0;
        for row in node.children().filter(|n| n.has_tag_name((MAIN, "row"))) {
            let number = row
                .attribute("r")
                .map(str::parse::<u32>)
                .transpose()
                .map_err(|_| "工作表行号无效")?
                .unwrap_or(last_row + 1);
            if number <= last_row || number > MAX_ROW {
                return Err("工作表行号越界、重复或乱序".into());
            }
            let mut cells = BTreeMap::new();
            let mut last_col = 0;
            for cell in row.children().filter(|n| n.has_tag_name((MAIN, "c"))) {
                let (r, c) = cell
                    .attribute("r")
                    .map(position)
                    .transpose()?
                    .unwrap_or((number, last_col + 1));
                if r != number || c <= last_col || c > MAX_COL {
                    return Err("单元格坐标越界、重复或乱序".into());
                }
                cells.insert(c, cell);
                last_col = c;
            }
            rows.insert(number, Row { node: row, cells });
            last_row = number;
        }
        Ok(Self { node, rows })
    }

    fn last_row(&self) -> u32 {
        self.rows.last_key_value().map_or(0, |(&n, _)| n)
    }
}

fn child<'a>(node: Node<'a, 'a>, name: &str) -> Option<Node<'a, 'a>> {
    node.children().find(|n| n.has_tag_name((MAIN, name)))
}

fn shared_string<'a>(cell: Node<'_, '_>, shared: &'a [String]) -> Result<&'a str, String> {
    child(cell, "v")
        .and_then(|v| v.text())
        .and_then(|v| v.parse::<usize>().ok())
        .and_then(|i| shared.get(i))
        .map(String::as_str)
        .ok_or_else(|| "共享字符串索引无效".into())
}

fn read_cell(cell: Node<'_, '_>, shared: &[String]) -> Result<Value, String> {
    let raw = child(cell, "v").and_then(|n| n.text());
    let value = match (cell.attribute("t").unwrap_or("n"), raw) {
        (_, None) if child(cell, "f").is_some() => Value::Null,
        ("s", _) => json!(shared_string(cell, shared)?),
        ("inlineStr", _) => json!(child(cell, "is").map(rich_text).unwrap_or_default()),
        (_, None) => Value::Null,
        ("b", Some("0" | "false")) => Value::Bool(false),
        ("b", Some("1" | "true")) => Value::Bool(true),
        ("b", Some(_)) => return Err("布尔单元格无效".into()),
        ("n", Some(number)) => {
            let n = number
                .parse()
                .ok()
                .or_else(|| serde_json::Number::from_f64(number.parse().ok()?))
                .ok_or("数值单元格无效")?;
            Value::Number(n)
        }
        (_, Some(text)) => json!(text),
    };
    if let Some(formula) = child(cell, "f") {
        let mut result = json!({"formula":formula.text(), "cached":value});
        if let Some(id) = formula.attribute("si") {
            result["shared"] = json!(id);
        }
        Ok(result)
    } else {
        Ok(value)
    }
}

pub(crate) fn read(data: &[u8], options: &ReadOptions) -> Result<Value, String> {
    let mut z = package::open(data)?;
    let book = Workbook::open(&mut z)?;
    let sheet = book.sheet(options.sheet.as_deref())?;
    let xml = package::text(&mut z, &sheet.path)?;
    let doc = parse(&xml)?;
    let grid = Grid::parse(doc.root_element())?;
    if options.offset > grid.last_row().max(1) as usize {
        return Err("起始行超出工作表范围".into());
    }
    let mut rows = Vec::new();
    let mut remaining = 64 * 1024;
    let mut truncated = false;
    let start = options.offset as u32;
    for (&number, row) in grid.rows.range(start..start + options.limit as u32) {
        let mut cells = serde_json::Map::new();
        for (&column, &cell) in &row.cells {
            let value = read_cell(cell, &book.shared)?;
            let size = value.to_string().len() + 12;
            if size > remaining {
                truncated = true;
                break;
            }
            remaining -= size;
            cells.insert(coordinate_from_index(column, number), value);
        }
        rows.push(json!({"row":number,"cells":cells}));
        if truncated {
            break;
        }
    }
    Ok(
        json!({"sheets":book.names(), "sheet":sheet.name, "last_row":grid.last_row(),
        "rows":rows, "truncated":truncated}),
    )
}

pub(crate) fn validate(data: &[u8]) -> Result<Value, String> {
    let mut z = package::open(data)?;
    let book = Workbook::open(&mut z)?;
    let mut formulas = 0;
    let mut uncached = 0;
    for sheet in &book.sheets {
        let xml = package::text(&mut z, &sheet.path)?;
        let doc = parse(&xml)?;
        let grid = Grid::parse(doc.root_element())?;
        for &cell in grid.rows.values().flat_map(|row| row.cells.values()) {
            if cell.attribute("t") == Some("s") {
                if child(cell, "f").is_none() || child(cell, "v").is_some() {
                    shared_string(cell, &book.shared)?;
                }
            } else if matches!(cell.attribute("t"), None | Some("n" | "b")) {
                read_cell(cell, &book.shared)?;
            }
            if child(cell, "f").is_some() {
                formulas += 1;
                if child(cell, "v").and_then(|v| v.text()).is_none() {
                    uncached += 1;
                }
            }
        }
    }
    Ok(json!({"sheets": book.names(), "formulas": formulas, "uncached_formulas":uncached}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Content {
    sheets: Vec<NewSheet>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewSheet {
    name: String,
    rows: Vec<Vec<Value>>,
}

enum Cell<'a> {
    Blank,
    Text(&'a str),
    Number(f64),
    Bool(bool),
    Formula(&'a str),
}

impl<'a> Cell<'a> {
    fn parse(value: &'a Value) -> Result<Self, String> {
        match value {
            Value::Null => Ok(Self::Blank),
            Value::Bool(b) => Ok(Self::Bool(*b)),
            Value::Number(n) => {
                let number = n.as_f64().ok_or("单元格数值无效")?;
                if !n.is_f64() && number.abs() > 999_999_999_999_999.0 {
                    return Err("超过 15 位的整数请用字符串保存，以免丢失精度".into());
                }
                Ok(Self::Number(number))
            }
            _ => {
                let formula = value.is_object();
                let text = if formula {
                    value
                        .get("formula")
                        .and_then(Value::as_str)
                        .filter(|_| value.as_object().is_some_and(|o| o.len() == 1))
                } else {
                    value.as_str()
                }
                .ok_or("单元格只接受字符串、数值、布尔、null 或 {formula: 字符串}")?;
                let max = if formula { 8192 } else { 32767 };
                if text.encode_utf16().count() > max
                    || text.chars().any(|c| {
                        (c < ' ' && !matches!(c, '\t' | '\n' | '\r'))
                            || matches!(c, '\u{fffe}' | '\u{ffff}')
                    })
                {
                    return Err("单元格文字过长或含非法 XML 字符".into());
                }
                if formula {
                    let expression = text.strip_prefix('=').unwrap_or(text);
                    if expression.trim().is_empty() || expression.starts_with('=') {
                        return Err("公式不能为空或含多余的等号".into());
                    }
                    Ok(Self::Formula(expression))
                } else {
                    Ok(Self::Text(text))
                }
            }
        }
    }
}

fn check_rows(rows: &[Vec<Value>], remaining: &mut usize) -> Result<(), String> {
    if rows.is_empty() {
        return Err("rows 至少需要一行".into());
    }
    for row in rows {
        if row.is_empty() || row.len() > MAX_COL as usize || row.len() > *remaining {
            return Err("每行需要 1 到 16384 个单元格，每次最多写入 100000 个单元格".into());
        }
        *remaining -= row.len();
    }
    Ok(())
}

pub(crate) fn create(content: &Value) -> Result<Vec<u8>, String> {
    let content = Content::deserialize(content).map_err(|e| format!("工作簿内容无效：{e}"))?;
    if !(1..=128).contains(&content.sheets.len()) {
        return Err("请提供 1 到 128 个工作表".into());
    }
    let mut book = new_file();
    let mut remaining = MAX_CELLS;
    let mut names = HashSet::new();
    let mut formulas = false;
    for (i, spec) in content.sheets.iter().enumerate() {
        check_name(&spec.name)?;
        if !names.insert(spec.name.to_lowercase()) {
            return Err("工作表名重复".into());
        }
        check_rows(&spec.rows, &mut remaining)?;
        let sheet = if i == 0 {
            let first = book.sheet_mut(0).map_err(|e| e.to_string())?;
            first.set_name(&spec.name);
            first
        } else {
            book.new_sheet(&spec.name).map_err(|e| e.to_string())?
        };
        for (row, values) in spec.rows.iter().enumerate() {
            for (column, value) in values.iter().enumerate() {
                let cell = sheet.cell_mut((column as u32 + 1, row as u32 + 1));
                match Cell::parse(value)? {
                    Cell::Blank => cell.set_blank(),
                    Cell::Bool(b) => cell.set_value_bool(b),
                    Cell::Number(n) => cell.set_value_number(n),
                    Cell::Text(s) => cell.set_value_string(s),
                    Cell::Formula(f) => {
                        formulas = true;
                        cell.set_formula(f)
                    }
                };
            }
        }
    }
    let mut bytes = Vec::new();
    write_writer(&book, &mut bytes).map_err(|e| format!("写入 XLSX 失败：{e}"))?;
    // umya's default cell formats reference xfId=0 without declaring the Normal
    // style. Supply that base style so readers need not repair the workbook.
    let mut z = package::open(&bytes)?;
    let mut xml = package::text(&mut z, "xl/styles.xml")?;
    let doc = parse(&xml)?;
    let formats = child(doc.root_element(), "cellXfs")
        .ok_or("缺少单元格格式")?
        .range();
    let mut replacements = BTreeMap::new();
    if child(doc.root_element(), "cellStyles").is_none() {
        drop(doc);
        xml.insert_str(formats.end, r#"<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>"#);
        xml.insert_str(formats.start, r#"<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>"#);
        replacements.insert("xl/styles.xml".into(), xml.into_bytes());
    }
    if formulas {
        edit::request_recalculation(&mut z, &mut replacements)?;
    }
    package::rewrite(z, replacements)
}
