use std::collections::BTreeMap;
use std::io::{Cursor, Read, Write};

use docx_rs::{Docx, Paragraph, Pic, Run};
use office::{ReadOptions, create, edit, read, validate};
use serde_json::json;
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

type Parts = BTreeMap<String, Vec<u8>>;

fn unpack(data: &[u8]) -> Parts {
    let mut zip = ZipArchive::new(Cursor::new(data)).unwrap();
    let mut parts = BTreeMap::new();
    for index in 0..zip.len() {
        let mut file = zip.by_index(index).unwrap();
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).unwrap();
        parts.insert(file.name().to_owned(), bytes);
    }
    parts
}

fn pack(parts: &Parts) -> Vec<u8> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, data) in parts {
        if name.ends_with('/') {
            writer
                .add_directory(name, SimpleFileOptions::default())
                .unwrap();
        } else {
            writer
                .start_file(name, SimpleFileOptions::default())
                .unwrap();
            writer.write_all(data).unwrap();
        }
    }
    writer.finish().unwrap().into_inner()
}

fn xml(parts: &Parts, part: &str) -> String {
    String::from_utf8(parts[part].clone()).unwrap()
}

#[test]
fn docx_create_read_and_edit_with_unicode_whitespace_and_styles() {
    let data = create(
        "docx",
        &json!({"paragraphs":[
            {"text":"说明 & <进度>","style":"heading1","size":18,"bold":true,"align":"center"},
            "第一行\n第二行\t12",
            {"text":"下一页","page_break_before":true}
        ]}),
    )
    .unwrap();
    let options = ReadOptions {
        offset: 2,
        limit: 1,
        sheet: None,
    };
    let result = read("docx", &data, &options).unwrap();
    assert_eq!(result["paragraph_count"], 3);
    assert_eq!(
        result["paragraphs"],
        json!([{"index":2,"text":"第一行\n第二行\t12","style":"Normal"}])
    );
    let result = edit("docx",&data,&[
        json!({"action":"replace_text","paragraph":1,"find":"& <进度>","replace":"& 完成 > 90%"}),
        json!({"action":"set_font","paragraph":1,"size":22,"color":"112233","italic":true,"font":"A & B"}),
        json!({"action":"set_font","paragraph":1,"size":23,"color":"123456"})
    ],&[]).unwrap();
    let output = read("docx", &result, &ReadOptions::default()).unwrap();
    assert_eq!(output["paragraphs"][0]["text"], "说明 & 完成 > 90%");
    assert_eq!(output["paragraphs"][0]["style"], "Heading1");
    let main = xml(&unpack(&result), "word/document.xml");
    assert!(main.contains("w:pageBreakBefore"));
    assert!(main.contains(r#"w:sz w:val="46""#));
    assert!(main.contains(r#"w:color w:val="123456""#));
    assert!(main.contains(r#"w:eastAsia="A &amp; B""#));
    assert!(!main.contains("112233"));
}

#[test]
fn word_edit_changes_only_matched_runs_and_preserves_embedded_media() {
    let image = vec![
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 4,
        0, 0, 0, 181, 28, 12, 2, 0, 0, 0, 11, 73, 68, 65, 84, 120, 218, 99, 100, 248, 15, 0, 1, 5,
        1, 1, 39, 24, 227, 102, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ];
    let mut bytes = Cursor::new(Vec::new());
    Docx::new()
        .add_paragraph(
            Paragraph::new()
                .add_run(Run::new().bold().add_text("前半"))
                .add_run(Run::new().italic().add_text("部分 保留")),
        )
        .add_paragraph(
            Paragraph::new().add_run(Run::new().add_image(Pic::new_with_dimensions(
                image.clone(),
                1,
                1,
            ))),
        )
        .build()
        .pack(&mut bytes)
        .unwrap();
    let data = bytes.into_inner();
    let result = edit(
        "docx",
        &data,
        &[json!({"action":"replace_text","paragraph":1,"find":"半部分","replace":"<更新>&"})],
        &[],
    )
    .unwrap();
    let mut original = unpack(&data);
    let mut changed = unpack(&result);
    let before = String::from_utf8(original.remove("word/document.xml").unwrap()).unwrap();
    let after = String::from_utf8(changed.remove("word/document.xml").unwrap()).unwrap();
    assert_eq!(
        before
            .replace("前半", "前&lt;更新&gt;&amp;")
            .replace("部分 保留", " 保留"),
        after
    );
    assert!(changed.values().any(|value| value == &image));
    assert_eq!(original, changed);
}

#[test]
fn slide_edits_follow_relationship_order_and_preserve_other_parts() {
    let deck = create(
        "pptx",
        &json!({"slides":[
            {"title":"第一张","body":"甲\n乙"},
            {"title":"第二张","bullets":["条目 A & B","未改动"]}
        ]}),
    )
    .unwrap();
    assert_eq!(validate("pptx", &deck).unwrap()["slide_count"], 2);
    let mut parts = unpack(&deck);
    let main = "ppt/presentation.xml";
    let reordered = xml(&parts, main)
        .replace("rId2", "TEMP")
        .replace("rId3", "rId2")
        .replace("TEMP", "rId3");
    parts.insert(main.into(), reordered.into_bytes());
    parts.insert(
        "ppt/notesSlides/notesSlide2.xml".into(),
        b"<notes>Retain this note</notes>".to_vec(),
    );
    let data = pack(&parts);
    let page = ReadOptions {
        offset: 1,
        limit: 1,
        sheet: None,
    };
    let result = read("pptx", &data, &page).unwrap();
    assert_eq!(result["slides"].as_array().unwrap().len(), 1);
    assert_eq!(result["slides"][0]["shapes"][0]["text"], "第二张");
    let result = edit("pptx",&data,&[
        json!({"action":"replace_text","slide":1,"shape":2,"find":"A & B","replace":"C < D"}),
        json!({"action":"set_font","slide":1,"shape":1,"size":25,"italic":true,"bold":false,"color":"AABBCC","font":"Noto Sans"}),
        json!({"action":"set_font","slide":1,"shape":1,"size":27})
    ],&[]).unwrap();
    let mut after = unpack(&result);
    let target = "ppt/slides/slide2.xml";
    let text = xml(&after, target);
    for expected in [
        r#"sz="2700""#,
        r#"b="0""#,
        r#"i="1""#,
        r#"<a:ea typeface="Noto Sans""#,
        "AABBCC",
        "C &lt; D",
    ] {
        assert!(text.contains(expected), "{expected}");
    }
    parts.remove(target);
    after.remove(target);
    assert_eq!(parts, after);
    let output = read("pptx", &result, &ReadOptions::default()).unwrap();
    assert_eq!(
        output["slides"][0]["shapes"][1]["text"],
        "条目 C < D\n未改动"
    );
    assert_eq!(output["slides"][1]["shapes"][1]["text"], "甲\n乙");
}

#[test]
fn ambiguous_or_invalid_edits_fail_without_rewriting_the_input() {
    let doc = create("docx", &json!({"paragraphs":["测试测试"]})).unwrap();
    for op in [
        json!({"action":"replace_text","paragraph":1,"find":"测试","replace":"1"}),
        json!({"action":"replace_text","paragraph":1,"find":"缺失","replace":"2"}),
        json!({"action":"replace_text","paragraph":1,"find":"","replace":"3"}),
        json!({"action":"replace_text","paragraph":1,"find":"测试测试","replace":"1","slide":1}),
        json!({"action":"set_font","paragraph":0,"size":14}),
        json!({"action":"set_font","paragraph":1,"color":"wrong"}),
        json!({"action":"set_font","paragraph":1,"size":0}),
        json!({"action":"set_font","paragraph":1,"bold":true,"other":1}),
        json!({"action":"set_font","paragraph":1}),
        json!({"action":"unsupported","paragraph":1}),
    ] {
        assert!(
            edit("docx", &doc, std::slice::from_ref(&op), &[]).is_err(),
            "{op}"
        );
    }
    let deck = create("pptx", &json!({"slides":[{"title":"标题"}]})).unwrap();
    for (slide, shape) in [(0, 1), (1, 0), (2, 1), (1, 2)] {
        let op = json!({"action":"set_font","slide":slide,"shape":shape,"bold":true});
        assert!(edit("pptx", &deck, &[op], &[]).is_err());
    }
    assert!(
        create(
            "docx",
            &json!({"paragraphs":[{"text":"x","unexpected":19}]})
        )
        .is_err()
    );
    assert!(create("docx", &json!({"paragraphs":["\u{1}"]})).is_err());
    assert!(
        create(
            "pptx",
            &json!({"slides":[{"title":"x","body":"y","bullets":["z"]}]})
        )
        .is_err()
    );
    assert!(create("pptx", &json!({"slides":[]})).is_err());
}

#[test]
fn malformed_structure_and_missing_slide_relationships_are_rejected() {
    let doc = create("docx", &json!({"paragraphs":["正文"]})).unwrap();
    let mut parts = unpack(&doc);
    let mut broken = parts.clone();
    broken.insert("_rels/.rels".into(), b"<Relationships/>".to_vec());
    assert!(validate("docx", &pack(&broken)).is_err());
    parts.insert(
        "word/document.xml".into(),
        b"<document><body/></document>".to_vec(),
    );
    assert!(validate("docx", &pack(&parts)).is_err());
    let deck = create("pptx", &json!({"slides":[{"title":"第一张"}]})).unwrap();
    let mut parts = unpack(&deck);
    let mut broken = parts.clone();
    broken.insert("[Content_Types].xml".into(), b"<Types/>".to_vec());
    assert!(validate("pptx", &pack(&broken)).is_err());
    parts.remove("ppt/slides/slide1.xml");
    assert!(validate("pptx", &pack(&parts)).is_err());
}

#[test]
fn text_edits_handle_namespace_aliases_cdata_tabs_and_space_preservation() {
    let data = create("docx", &json!({"paragraphs":["原文"]})).unwrap();
    let mut parts = unpack(&data);
    let main = "word/document.xml";
    let raw = r#"<doc:document xmlns:doc="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <doc:body><doc:p>
        <doc:pPr><doc:tabs><doc:tab doc:val="left" doc:pos="720"/></doc:tabs></doc:pPr>
        <doc:r><doc:t>甲<![CDATA[乙 & 丙]]>丁</doc:t><doc:tab/><doc:t>末尾</doc:t></doc:r>
        </doc:p></doc:body></doc:document>"#;
    parts.insert(main.into(), raw.as_bytes().to_vec());
    let data = pack(&parts);
    let before = read("docx", &data, &ReadOptions::default()).unwrap();
    assert_eq!(before["paragraphs"][0]["text"], "甲乙 & 丙丁\t末尾");
    let data = edit(
        "docx",
        &data,
        &[
            json!({"action":"replace_text","paragraph":1,"find":"甲乙 & 丙","replace":" A & B "}),
            json!({"action":"set_font","paragraph":1,"size":13}),
        ],
        &[],
    )
    .unwrap();
    let after = read("docx", &data, &ReadOptions::default()).unwrap();
    assert_eq!(after["paragraphs"][0]["text"], " A & B 丁\t末尾");
    let result = xml(&unpack(&data), main);
    assert_eq!(result.matches("<doc:rPr>").count(), 1);
    assert!(result.contains(r#"<doc:t xml:space="preserve"> A &amp; B 丁</doc:t>"#));
}

#[test]
fn large_xml_node_counts_fail_validation() {
    let data = create("docx", &json!({"paragraphs":["原文"]})).unwrap();
    let mut parts = unpack(&data);
    let main = "word/document.xml";
    let crowded = xml(&parts, main).replace(
        "</w:body>",
        &format!("{}</w:body>", "<w:p/>".repeat(251_000)),
    );
    parts.insert(main.into(), crowded.into_bytes());
    assert!(validate("docx", &pack(&parts)).is_err());
}

#[test]
fn read_previews_bound_long_multibyte_text() {
    let doc = create("docx", &json!({"paragraphs":vec!["中".repeat(5000); 20]})).unwrap();
    let output = read("docx", &doc, &ReadOptions::default()).unwrap();
    assert_eq!(output["paragraph_count"], 20);
    assert_eq!(output["paragraphs"][0]["truncated"], true);
    assert!(output.to_string().len() < 26_000);
}
