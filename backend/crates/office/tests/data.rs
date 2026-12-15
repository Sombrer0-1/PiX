use lopdf::{Document, Object, Stream, dictionary};
use office::{ReadOptions, create, edit, read, validate};
use serde_json::json;
use std::io::{Cursor, Read, Write};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

#[test]
fn creates_typed_cells_and_keeps_literal_formulas() {
    let bytes = create("xlsx", &json!({"sheets":[
        {"name":"数据", "rows":[["订单","数量"],["0001",12.5,true,null,"=2+3",{"formula":"=SUM(B2:B2)"}]]},
        {"name":"对照", "rows":[[{"formula":"'数据'!B2"}]]}
    ]})).unwrap();
    let result = read(
        "xlsx",
        &bytes,
        &ReadOptions {
            offset: 2,
            limit: 1,
            sheet: None,
        },
    )
    .unwrap();
    assert_eq!(result["sheets"], json!(["数据", "对照"]));
    let cells = &result["rows"][0]["cells"];
    assert_eq!(cells["A2"], "0001");
    assert_eq!(cells["B2"], 12.5);
    assert_eq!(cells["C2"], true);
    assert!(cells["D2"].is_null());
    assert_eq!(cells["E2"], "=2+3");
    assert_eq!(cells["F2"]["formula"], "SUM(B2:B2)");
    assert_eq!(validate("xlsx", &bytes).unwrap()["formulas"], 2);
    assert!(part(&bytes, "xl/styles.xml").contains(r#"<cellStyle name="Normal" xfId="0""#));
    assert!(part(&bytes, "xl/workbook.xml").contains(r#"fullCalcOnLoad="1""#));
    let changed = edit(
        "xlsx",
        &bytes,
        &[
            json!({"action":"set_cell","cell":"B2","value":false}),
            json!({"action":"append_rows","rows":[["0002",5]]}),
        ],
        &[],
    )
    .unwrap();
    let reopened = umya_spreadsheet::reader::xlsx::read_reader(Cursor::new(changed), true).unwrap();
    assert_eq!(reopened.sheet(0).unwrap().value("B2"), "FALSE");
    assert_eq!(reopened.sheet(0).unwrap().value("A3"), "0002");
    assert_eq!(
        reopened.sheet(1).unwrap().cell("A1").unwrap().formula(),
        "'数据'!B2"
    );
}

// A package with nonsequential part names, like those produced by external applications.
fn workbook(rows: &str) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    let rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    let parts = [
        ("[Content_Types].xml",r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
            <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>"#.into()),
        ("_rels/.rels",format!(r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
            <Relationship Id="rId1" Type="{rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>"#)),
        ("xl/workbook.xml", format!(r#"<workbook xmlns="{main}" xmlns:r="{rel}"><sheets>
            <sheet name="Data" sheetId="1" r:id="rId9"/><sheet name="Other" sheetId="3" state="hidden" r:id="rId2"/>
            </sheets><calcPr calcId="1" fullCalcOnLoad="0"/></workbook>"#)),
        ("xl/_rels/workbook.xml.rels",format!(r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
            <Relationship Id="rId2" Type="{rel}/worksheet" Target="worksheets/other.xml"/>
            <Relationship Id="rId9" Type="{rel}/worksheet" Target="/xl/worksheets/data.xml"/>
            </Relationships>"#)),
        ("xl/worksheets/data.xml",format!(r#"<worksheet xmlns="{main}"><dimension ref="A1:D3"/>{rows}</worksheet>"#)),
        ("xl/worksheets/other.xml",format!(r#"<worksheet xmlns="{main}"><sheetData><row r="1">
            <c r="A1"><f>Data!A1</f><v>10</v></c></row></sheetData></worksheet>"#)),
        ("xl/charts/chart1.xml","<chart>preserve me</chart>".into()),
        ("xl/styles.xml","<styleSheet/>".into()),
    ];
    for (name, text) in parts {
        zip.start_file(name, SimpleFileOptions::default()).unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

fn part(bytes: &[u8], path: &str) -> String {
    let mut zip = ZipArchive::new(Cursor::new(bytes)).unwrap();
    let mut xml = String::new();
    zip.by_name(path).unwrap().read_to_string(&mut xml).unwrap();
    xml
}

#[test]
fn updates_workbook_without_rewriting_charts_or_retaining_stale_results() {
    let source = workbook(
        r#"<sheetData>
        <row r="1"><c r="A1" s="3"><v>10</v></c><c r="D1"><f>A1*2</f><v>20</v></c></row>
        <row r="3" ht="20"/></sheetData><mergeCells><mergeCell ref="A3:B3"/></mergeCells>"#,
    );
    let result = edit(
        "xlsx",
        &source,
        &[
            json!({"action":"set_cell","sheet":"Data","cell":"a1","value":25}),
            json!({"action":"set_cell","cell":"B1","value":" <甲 & 乙> "}),
            json!({"action":"set_cell","cell":"C1","value":{"formula":"A1+1"}}),
            json!({"action":"set_cell","cell":"B2","value":true}),
            json!({"action":"set_cell","cell":"A3","value":"合计"}),
            json!({"action":"append_rows","rows":[[null,"=1+2",false],[11]]}),
        ],
        &[],
    )
    .unwrap();
    for path in [
        "xl/charts/chart1.xml",
        "xl/styles.xml",
        "xl/_rels/workbook.xml.rels",
    ] {
        assert_eq!(part(&source, path), part(&result, path));
    }
    let xml = part(&result, "xl/worksheets/data.xml");
    assert!(part(&result, "xl/workbook.xml").contains(r#"fullCalcOnLoad="1""#));
    assert!(xml.contains(r#"r="A1" s="3"><v>25</v>"#));
    assert!(xml.contains(r#"<dimension ref="A1:D5""#));
    assert!(xml.contains(r#"<row r="3" ht="20">"#));
    let rows = &read("xlsx", &result, &ReadOptions::default()).unwrap()["rows"];
    assert_eq!(rows[0]["cells"]["B1"], " <甲 & 乙> ");
    assert_eq!(
        rows[0]["cells"]["D1"],
        json!({"formula":"A1*2","cached":null})
    );
    assert_eq!(rows[1]["cells"]["B2"], true);
    assert_eq!(rows[3]["cells"]["B4"], "=1+2");
    let other = read(
        "xlsx",
        &result,
        &ReadOptions {
            sheet: Some("Other".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        other["rows"][0]["cells"]["A1"],
        json!({"formula":"Data!A1","cached":null})
    );
    assert_eq!(validate("xlsx", &result).unwrap()["uncached_formulas"], 3);
    assert!(
        edit(
            "xlsx",
            &source,
            &[json!({"action":"set_cell","cell":"B3","value":0})],
            &[]
        )
        .is_err()
    );
}

#[test]
fn sparse_sheet_and_invalid_operations_are_bounded() {
    let source = workbook("<sheetData/>");
    let result = edit(
        "xlsx",
        &source,
        &[json!({"action":"set_cell","cell":"XFD1048576","value":"end"})],
        &[],
    )
    .unwrap();
    let read_last = read(
        "xlsx",
        &result,
        &ReadOptions {
            offset: 1_048_576,
            limit: 1,
            sheet: None,
        },
    )
    .unwrap();
    assert_eq!(read_last["rows"][0]["cells"]["XFD1048576"], "end");
    assert!(
        edit(
            "xlsx",
            &result,
            &[json!({"action":"append_rows","rows":[[1]]})],
            &[]
        )
        .is_err()
    );
    for cell in ["A0", "!A1", "XFE1", "A1048577", "A1:B2", "A+1"] {
        assert!(
            edit(
                "xlsx",
                &source,
                &[json!({"action":"set_cell","cell":cell,"value":1})],
                &[]
            )
            .is_err()
        );
    }
    assert!(
        create(
            "xlsx",
            &json!({"sheets":[{"name":"a","rows":[[1]]},{"name":"A","rows":[[2]]}]})
        )
        .is_err()
    );
    assert!(
        validate(
            "xlsx",
            &workbook(r#"<sheetData><row r="1"><c r="B2"/></row></sheetData>"#)
        )
        .is_err()
    );
    assert!(
        validate(
            "xlsx",
            &workbook(r#"<sheetData><row r="1"><c r="A1"><v>NaN</v></c></row></sheetData>"#)
        )
        .is_err()
    );
}

fn pdf(labels: &[&str], rotation: i64) -> Vec<u8> {
    let mut doc = Document::with_version("1.7");
    let root = doc.new_object_id();
    let font =
        doc.add_object(dictionary! {"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>"Courier"});
    let mut pages = Vec::new();
    for text in labels {
        let content = format!("BT /F1 12 Tf 50 600 Td ({text}) Tj ET");
        let stream = doc.add_object(Stream::new(dictionary! {}, content.into_bytes()));
        let page = doc.add_object(dictionary! {"Type"=>"Page","Parent"=>root,"Contents"=>stream});
        pages.push(Object::Reference(page));
    }
    doc.set_object(
        root,
        dictionary! {
            "Type"=>"Pages", "Count"=>labels.len() as i64, "Kids"=>pages, "Rotate"=>rotation,
            "MediaBox"=>vec![0.into(),0.into(),500.into(),800.into()],
            "Resources"=>dictionary!{"Font"=>dictionary!{"F1"=>font}},
        },
    );
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>root});
    doc.trailer.set("Root", catalog);
    doc.compress();
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    bytes
}

#[test]
fn merges_and_selects_pdf_pages_in_requested_order_with_inherited_attributes() {
    let source = pdf(&["one", "two", "three"], 90);
    let merged = edit(
        "pdf",
        &source,
        &[
            json!({"action":"merge"}),
            json!({"action":"select_pages","pages":[4,2,1]}),
        ],
        &[pdf(&["other"], 180)],
    )
    .unwrap();
    assert_eq!(validate("pdf", &merged).unwrap()["page_count"], 3);
    let doc = Document::load_mem(&merged).unwrap();
    for (n, rotation) in [(1, 180), (2, 90), (3, 90)] {
        let page = doc.get_dictionary(doc.get_pages()[&n]).unwrap();
        assert_eq!(
            page.get_deref(b"Rotate", &doc).unwrap().as_i64().unwrap(),
            rotation
        );
        assert_eq!(
            page.get_deref(b"MediaBox", &doc)
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            4
        );
    }
    let result = read("pdf", &merged, &ReadOptions::default()).unwrap();
    assert_eq!(result["pages"][0]["text"], "other");
    assert_eq!(result["pages"][1]["text"], "two");
    assert_eq!(result["pages"][2]["text"], "one");
    let selected = edit(
        "pdf",
        &source,
        &[json!({"action":"select_pages","pages":[3,1]})],
        &[],
    )
    .unwrap();
    let result = read(
        "pdf",
        &selected,
        &ReadOptions {
            offset: 2,
            limit: 1,
            sheet: None,
        },
    )
    .unwrap();
    assert_eq!(result["pages"].as_array().unwrap().len(), 1);
    assert_eq!(result["pages"][0]["text"], "one");
}

#[test]
fn rejects_invalid_pdf_edits_and_excessive_decompression() {
    let source = pdf(&["test"], 0);
    for op in [
        json!({"action":"merge"}),
        json!({"action":"select_pages","pages":[2]}),
        json!({"action":"select_pages","pages":[0]}),
        json!({"action":"select_pages","pages":[1,1]}),
        json!({"action":"select_pages","pages":[]}),
    ] {
        assert!(edit("pdf", &source, &[op], &[]).is_err());
    }
    assert!(validate("pdf", b"%PDF-1.7\nbad").is_err());
    assert!(
        edit(
            "pdf",
            &source,
            &[json!({"action":"merge","pages":[1]})],
            std::slice::from_ref(&source)
        )
        .is_err()
    );
    let compressed = pdf(&[&"a".repeat(4 * 1024 * 1024)], 0);
    assert!(compressed.len() < 100_000);
    assert!(read("pdf", &compressed, &ReadOptions::default()).is_err());
}
