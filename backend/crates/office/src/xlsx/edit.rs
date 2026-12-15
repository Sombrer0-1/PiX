use super::{
    Cell, Grid, MAIN, MAX_CELLS, MAX_ROW, Workbook, check_rows, child, package, parse, position,
};
use quick_xml::escape::escape;
use roxmltree::Node;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::ops::Range;
use umya_spreadsheet::helper::coordinate::coordinate_from_index;

type Changes<'a> = BTreeMap<u32, BTreeMap<u32, Cell<'a>>>;
type Patches = Vec<(Range<usize>, String)>;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Operation {
    SetCell {
        sheet: Option<String>,
        cell: String,
        value: Value,
    },
    AppendRows {
        sheet: Option<String>,
        rows: Vec<Vec<Value>>,
    },
}

fn changes<'a>(
    ops: &'a [Operation],
    mut last: u32,
    remaining: &mut usize,
) -> Result<Changes<'a>, String> {
    let mut result = Changes::new();
    for op in ops {
        match op {
            Operation::SetCell { cell, value, .. } => {
                let (row, col) = position(cell)?;
                *remaining = remaining.checked_sub(1).ok_or("编辑的单元格过多")?;
                result
                    .entry(row)
                    .or_default()
                    .insert(col, Cell::parse(value)?);
                last = last.max(row);
            }
            Operation::AppendRows { rows, .. } => {
                check_rows(rows, remaining)?;
                if last + rows.len() as u32 > MAX_ROW {
                    return Err("追加后超过 XLSX 最大行数".into());
                }
                for row in rows {
                    last += 1;
                    let cells = result.entry(last).or_default();
                    for (i, value) in row.iter().enumerate() {
                        cells.insert(i as u32 + 1, Cell::parse(value)?);
                    }
                }
            }
        }
    }
    Ok(result)
}

fn cell_xml(
    row: u32,
    col: u32,
    value: &Cell<'_>,
    original: Option<Node<'_, '_>>,
    chain: bool,
) -> Result<String, String> {
    let address = coordinate_from_index(col, row);
    let mut open = format!(r#"<c r="{address}""#);
    if let Some(cell) = original {
        if cell
            .attributes()
            .any(|attr| !matches!(attr.name(), "r" | "s" | "t"))
            || cell
                .children()
                .any(|n| n.is_element() && !matches!(n.tag_name().name(), "f" | "v" | "is"))
        {
            return Err(format!("{address} 含扩展数据，无法安全覆盖"));
        }
        if let Some(style) = cell.attribute("s") {
            let style: u32 = style.parse().map_err(|_| "单元格样式索引无效")?;
            open.push_str(&format!(r#" s="{style}""#));
        }
        if let Some(formula) = child(cell, "f")
            && (chain || formula.attribute("t").is_some_and(|t| t != "normal"))
        {
            return Err(format!("{address} 包含计算链或特殊公式，无法直接覆盖"));
        }
    }
    Ok(match value {
        Cell::Blank => format!("{open}/>"),
        Cell::Text(text) => format!(
            r#"{open} t="inlineStr"><is><t xml:space="preserve">{}</t></is></c>"#,
            escape(*text)
        ),
        Cell::Bool(b) => format!(r#"{open} t="b"><v>{}</v></c>"#, u8::from(*b)),
        Cell::Number(number) => format!("{open}><v>{number}</v></c>"),
        Cell::Formula(formula) => format!("{open}><f>{}</f></c>", escape(*formula)),
    })
}

fn check_ranges(root: Node<'_, '_>, updates: &Changes<'_>) -> Result<(), String> {
    if child(root, "sheetProtection")
        .is_some_and(|node| matches!(node.attribute("sheet"), Some("1" | "true")))
    {
        return Err("不能编辑受保护的工作表".into());
    }
    let mut budget = 1_000_000usize;
    for node in root.descendants().filter(|n| {
        n.has_tag_name((MAIN, "mergeCell"))
            || n.has_tag_name((MAIN, "f"))
                && matches!(n.attribute("t"), Some("array" | "dataTable"))
    }) {
        let range = node
            .attribute("ref")
            .ok_or("合并单元格或数组公式缺少范围")?;
        let (start, end) = range.split_once(':').unwrap_or((range, range));
        let (r1, c1) = position(start)?;
        let (r2, c2) = position(end)?;
        if r1 > r2 || c1 > c2 {
            return Err("单元格区域无效".into());
        }
        for (&row, cells) in updates.range(r1..=r2) {
            budget = budget
                .checked_sub(1)
                .ok_or("工作表的合并区域或数组公式过于复杂")?;
            for (&col, _) in cells.range(c1..=c2) {
                if !node.has_tag_name((MAIN, "mergeCell")) || (row, col) != (r1, c1) {
                    return Err(format!("不能覆盖数组公式或合并区域 {range} 的非首单元格"));
                }
            }
        }
    }
    Ok(())
}

// Insert into an empty, possibly self-closing sheetData/row or after its last child.
fn append_children(
    node: Node<'_, '_>,
    content: String,
    patches: &mut Patches,
) -> Result<(), String> {
    if content.is_empty() {
        return Ok(());
    }
    let span = node.range();
    let raw = &node.document().input_text()[span.clone()];
    if raw.ends_with("/>") {
        let tag = raw[1..]
            .split([' ', '/', '\n', '\r', '\t'])
            .next()
            .ok_or("无效的 XML 元素")?;
        patches.push((span.end - 2..span.end, format!(">{content}</{tag}>")));
    } else {
        let at = span.start + raw.rfind("</").ok_or("缺少 XML 结束标签")?;
        patches.push((at..at, content));
    }
    Ok(())
}

fn update_cells(
    grid: &Grid<'_>,
    updates: &Changes<'_>,
    chain: bool,
    patches: &mut Patches,
) -> Result<(), String> {
    let root = grid.node.document().root_element();
    check_ranges(root, updates)?;
    if grid.node.default_namespace() != Some(MAIN) {
        return Err("暂不支持修改使用命名空间前缀的工作表".into());
    }
    let mut tail = String::new();
    let mut max_row = grid.last_row();
    let mut max_col = grid
        .rows
        .values()
        .filter_map(|r| r.cells.keys().next_back())
        .copied()
        .max()
        .unwrap_or(1);
    for (&number, cells) in updates {
        let row = grid.rows.get(&number);
        let mut added = String::new();
        max_row = max_row.max(number);
        for (&column, value) in cells {
            max_col = max_col.max(column);
            let original = row.and_then(|r| r.cells.get(&column)).copied();
            let xml = cell_xml(number, column, value, original, chain)?;
            if let Some(cell) = original {
                patches.push((cell.range(), xml));
            } else if let Some((_, next)) = row.and_then(|r| r.cells.range(column..).next()) {
                let at = next.range().start;
                patches.push((at..at, xml));
            } else {
                added.push_str(&xml);
            }
        }
        if let Some(row) = row {
            if let Some(spans) = row.node.attribute_node("spans") {
                patches.push((spans.range(), String::new()));
            }
            append_children(row.node, added, patches)?;
        } else {
            let xml = format!(r#"<row r="{number}">{added}</row>"#);
            if let Some((_, next)) = grid.rows.range(number..).next() {
                let at = next.node.range().start;
                patches.push((at..at, xml));
            } else {
                tail.push_str(&xml);
            }
        }
    }
    append_children(grid.node, tail, patches)?;
    if let Some(dimension) = child(root, "dimension").and_then(|d| d.attribute_node("ref")) {
        let range = dimension.value();
        let (r, c) = position(range.rsplit(':').next().unwrap_or(range))?;
        let end = coordinate_from_index(max_col.max(c), max_row.max(r));
        patches.push((dimension.range_value(), format!("A1:{end}")));
    }
    Ok(())
}

fn patch_sheet(
    xml: &str,
    ops: &[Operation],
    chain: bool,
    remaining: &mut usize,
    recalc: &mut bool,
) -> Result<Option<Vec<u8>>, String> {
    let doc = parse(xml)?;
    let grid = Grid::parse(doc.root_element())?;
    let updates = changes(ops, grid.last_row(), remaining)?;
    let mut patches = Patches::new();
    if !updates.is_empty() {
        update_cells(&grid, &updates, chain, &mut patches)?;
        *recalc |= updates
            .values()
            .flat_map(|row| row.values())
            .any(|v| matches!(v, Cell::Formula(_)));
    }
    // Formula dependencies can cross sheets. Never return an old result for new inputs.
    for (&row, existing) in &grid.rows {
        for (&column, &cell) in &existing.cells {
            if !updates.get(&row).is_some_and(|c| c.contains_key(&column))
                && child(cell, "f").is_some()
                && let Some(cache) = child(cell, "v")
                && cache.text().is_some()
            {
                *recalc = true;
                patches.push((cache.range(), String::new()));
            }
        }
    }
    if patches.is_empty() {
        return Ok(None);
    }
    // Stable ordering places insertions before a replacement at the same offset.
    patches.sort_by_key(|(range, _)| (range.start, range.end));
    let mut changed = String::with_capacity(xml.len());
    let mut cursor = 0;
    for (range, replacement) in patches {
        changed.push_str(xml.get(cursor..range.start).ok_or("工作表修改范围冲突")?);
        changed.push_str(&replacement);
        cursor = range.end;
    }
    changed.push_str(&xml[cursor..]);
    Ok(Some(changed.into_bytes()))
}

pub(super) fn request_recalculation(
    z: &mut package::Archive<'_>,
    replacements: &mut BTreeMap<String, Vec<u8>>,
) -> Result<(), String> {
    let mut xml = package::text(z, "xl/workbook.xml")?;
    let doc = parse(&xml)?;
    let root = doc.root_element();
    let (range, text) = if let Some(calc) = child(root, "calcPr") {
        if let Some(attr) = calc.attribute_node("fullCalcOnLoad") {
            if matches!(attr.value(), "1" | "true") {
                return Ok(());
            }
            (attr.range_value(), "1")
        } else {
            let range = calc.range();
            let at = range.start
                + xml[range]
                    .find([' ', '\t', '\n', '\r', '>', '/'])
                    .ok_or("计算属性无效")?;
            (at..at, r#" fullCalcOnLoad="1""#)
        }
    } else {
        let at = root
            .children()
            .rfind(|n| {
                matches!(
                    n.tag_name().name(),
                    "sheets" | "functionGroups" | "externalReferences" | "definedNames"
                )
            })
            .ok_or("工作表定义无效")?
            .range()
            .end;
        (
            at..at,
            r#"<calcPr xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" fullCalcOnLoad="1"/>"#,
        )
    };
    xml.replace_range(range, text);
    replacements.insert("xl/workbook.xml".into(), xml.into_bytes());
    Ok(())
}

pub(crate) fn edit(data: &[u8], operations: &[Value]) -> Result<Vec<u8>, String> {
    let mut z = package::open(data)?;
    let book = Workbook::open(&mut z)?;
    let mut grouped = BTreeMap::<&str, Vec<Operation>>::new();
    for operation in operations {
        let op =
            Operation::deserialize(operation).map_err(|e| format!("XLSX 编辑参数无效：{e}"))?;
        let name = match &op {
            Operation::SetCell { sheet, .. } | Operation::AppendRows { sheet, .. } => {
                sheet.as_deref()
            }
        };
        let sheet = book.sheet(name)?;
        grouped.entry(&sheet.path).or_default().push(op);
    }
    let chain = z
        .file_names()
        .any(|name| name.eq_ignore_ascii_case("xl/calcChain.xml"));
    let mut remaining = MAX_CELLS;
    let mut replacements = BTreeMap::new();
    let mut recalc = false;
    for sheet in &book.sheets {
        let xml = package::text(&mut z, &sheet.path)?;
        let ops = grouped
            .get(sheet.path.as_str())
            .map_or(&[][..], Vec::as_slice);
        if let Some(bytes) = patch_sheet(&xml, ops, chain, &mut remaining, &mut recalc)? {
            replacements.insert(sheet.path.clone(), bytes);
        }
    }
    if recalc {
        request_recalculation(&mut z, &mut replacements)?;
    }
    package::rewrite(z, replacements)
}
