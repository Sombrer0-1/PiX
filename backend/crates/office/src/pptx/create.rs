//! Minimal 16:9 PresentationML master and blank layout. Each title and body
//! is a native editable shape, and each bullet is a paragraph.

use std::io::{Cursor, Write};

use quick_xml::escape::escape;
use serde::Deserialize;
use serde_json::Value;
use zip::{ZipWriter, write::SimpleFileOptions};

use crate::document_xml::{A, P, R, REL, check_text};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Deck {
    slides: Vec<Slide>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Slide {
    title: String,
    body: Option<String>,
    bullets: Option<Vec<String>>,
}

const TREE: &str =
    r#"<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>"#;
const MIME: &str = "application/vnd.openxmlformats-officedocument.presentationml";

fn theme() -> String {
    let fill = r#"<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>"#;
    let font = r#"<a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface="Arial"/>"#;
    let fills = fill.repeat(3);
    let lines = format!(r#"<a:ln w="12700">{fill}</a:ln>"#).repeat(3);
    let effects = "<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3);
    format!(
        r#"<a:theme xmlns:a="{A}" name="PiX"><a:themeElements>
<a:clrScheme name="PiX">
<a:dk1><a:srgbClr val="163A55"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
<a:dk2><a:srgbClr val="29465C"/></a:dk2><a:lt2><a:srgbClr val="EAF3F5"/></a:lt2>
<a:accent1><a:srgbClr val="147C83"/></a:accent1><a:accent2><a:srgbClr val="BC5731"/></a:accent2>
<a:accent3><a:srgbClr val="486FAD"/></a:accent3><a:accent4><a:srgbClr val="DEB154"/></a:accent4>
<a:accent5><a:srgbClr val="914368"/></a:accent5><a:accent6><a:srgbClr val="567956"/></a:accent6>
<a:hlink><a:srgbClr val="095FAF"/></a:hlink><a:folHlink><a:srgbClr val="794676"/></a:folHlink>
</a:clrScheme>
<a:fontScheme name="PiX"><a:majorFont>{font}</a:majorFont><a:minorFont>{font}</a:minorFont></a:fontScheme>
<a:fmtScheme name="PiX"><a:fillStyleLst>{fills}</a:fillStyleLst><a:lnStyleLst>{lines}</a:lnStyleLst>
<a:effectStyleLst>{effects}</a:effectStyleLst><a:bgFillStyleLst>{fills}</a:bgFillStyleLst></a:fmtScheme>
</a:themeElements></a:theme>"#
    )
}

fn shape(title: bool, y: u32, height: u32, paragraphs: &str) -> String {
    let (id, name, role, anchor) = if title {
        (2, "Title", r#"<p:ph type="title"/>"#, "ctr")
    } else {
        (3, "Body", "", "t")
    };
    let textbox = if title { "" } else { r#" txBox="1""# };
    format!(
        r#"<p:sp>
<p:nvSpPr><p:cNvPr id="{id}" name="{name}"/><p:cNvSpPr{textbox}/><p:nvPr>{role}</p:nvPr></p:nvSpPr>
<p:spPr><a:xfrm><a:off x="762000" y="{y}"/><a:ext cx="10668000" cy="{height}"/></a:xfrm>
<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>
<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="{anchor}"><a:normAutofit/></a:bodyPr>
<a:lstStyle/>{paragraphs}</p:txBody></p:sp>"#
    )
}

fn slide_xml(slide: &Slide) -> Result<String, String> {
    check_text(&slide.title, 100)?;
    if slide.title.trim().is_empty() || slide.title.contains(['\n', '\t']) {
        return Err("title 需要单行非空文本。".into());
    }
    let lines: Vec<&str> = match (&slide.body, &slide.bullets) {
        (None, None) => Vec::new(),
        (Some(text), None) if !text.trim().is_empty() => text.split('\n').take(13).collect(),
        (None, Some(items))
            if !items.is_empty()
                && items
                    .iter()
                    .all(|s| !s.trim().is_empty() && !s.contains('\n')) =>
        {
            items.iter().map(String::as_str).collect()
        }
        _ => {
            return Err(
                "每页可选 body 或 bullets，两者不可同时填写，项目须为非空单行文本。".into(),
            );
        }
    };
    if lines.len() > 12 {
        return Err("每页正文最多 12 行或 12 个项目。".into());
    }
    let title = escape(&slide.title);
    let size = if slide.title.chars().count() > 40 {
        2600
    } else {
        3400
    };
    let heading = format!(
        r#"<a:p><a:pPr><a:buNone/></a:pPr><a:r><a:rPr sz="{size}" b="1"><a:solidFill><a:srgbClr val="163A55"/></a:solidFill></a:rPr><a:t>{title}</a:t></a:r></a:p>"#
    );
    let mut shapes = if lines.is_empty() {
        shape(true, 1905000, 3048000, &heading)
    } else {
        shape(true, 393700, 1371600, &heading)
    };
    if !lines.is_empty() {
        let style = if slide.bullets.is_some() {
            r#"<a:pPr marL="342900" indent="-285750"><a:spcAft><a:spcPts val="1000"/></a:spcAft><a:buClr><a:srgbClr val="147C83"/></a:buClr><a:buChar char="•"/></a:pPr>"#
        } else {
            r#"<a:pPr><a:spcAft><a:spcPts val="1000"/></a:spcAft><a:buNone/></a:pPr>"#
        };
        let size = if lines.len() > 7 { 1500 } else { 2000 };
        let mut paragraphs = String::new();
        for line in lines {
            check_text(line, 320)?;
            let value = escape(line);
            paragraphs.push_str(&format!(r#"<a:p>{style}<a:r><a:rPr sz="{size}"><a:solidFill><a:srgbClr val="29465C"/></a:solidFill></a:rPr><a:t>{value}</a:t></a:r></a:p>"#));
        }
        shapes.push_str(&shape(false, 1968500, 4406900, &paragraphs));
    }
    Ok(format!(
        r#"<p:sld xmlns:p="{P}" xmlns:a="{A}" xmlns:r="{R}"><p:cSld><p:spTree>{TREE}{shapes}</p:spTree></p:cSld></p:sld>"#
    ))
}

fn rels(links: &[(&str, &str)]) -> String {
    let mut result = format!(r#"<Relationships xmlns="{REL}">"#);
    for (index, (kind, target)) in links.iter().enumerate() {
        result.push_str(&format!(
            r#"<Relationship Id="rId{}" Type="{R}/{kind}" Target="{target}"/>"#,
            index + 1
        ));
    }
    result.push_str("</Relationships>");
    result
}

pub(crate) fn create(content: &Value) -> Result<Vec<u8>, String> {
    if content
        .get("slides")
        .and_then(Value::as_array)
        .is_none_or(|items| !items.iter().all(Value::is_object))
    {
        return Err("PPTX content 必须是包含 slides 数组的对象，且每页必须为对象。".into());
    }
    let deck = Deck::deserialize(content).map_err(|e| format!("PPTX 参数无效，{e}"))?;
    if !(1..=200).contains(&deck.slides.len()) {
        return Err("slides 需要 1 到 200 张幻灯片。".into());
    }
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let mut add = |path: &str, xml: &str| -> Result<(), String> {
        zip.start_file(path, SimpleFileOptions::default())
            .map_err(|e| e.to_string())?;
        zip.write_all(xml.as_bytes()).map_err(|e| e.to_string())
    };
    add(
        "_rels/.rels",
        &rels(&[("officeDocument", "ppt/presentation.xml")]),
    )?;
    add("ppt/theme/theme1.xml", &theme())?;
    add(
        "ppt/slideMasters/slideMaster1.xml",
        &format!(
            r#"<p:sldMaster xmlns:p="{P}" xmlns:a="{A}" xmlns:r="{R}">
<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></p:bgPr></p:bg>
<p:spTree>{TREE}<p:sp><p:nvSpPr><p:cNvPr id="2" name="Accent"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="68580"/></a:xfrm>
<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="147C83"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp></p:spTree></p:cSld>
<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>"#
        ),
    )?;
    add(
        "ppt/slideMasters/_rels/slideMaster1.xml.rels",
        &rels(&[
            ("slideLayout", "../slideLayouts/slideLayout1.xml"),
            ("theme", "../theme/theme1.xml"),
        ]),
    )?;
    add(
        "ppt/slideLayouts/slideLayout1.xml",
        &format!(
            r#"<p:sldLayout xmlns:p="{P}" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>{TREE}</p:spTree></p:cSld></p:sldLayout>"#
        ),
    )?;
    add(
        "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
        &rels(&[("slideMaster", "../slideMasters/slideMaster1.xml")]),
    )?;
    let mut types = format!(
        r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="{MIME}.presentation.main+xml"/>
<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="{MIME}.slideLayout+xml"/>
<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="{MIME}.slideMaster+xml"/>"#
    );
    let mut ids = String::new();
    let mut targets = Vec::new();
    let layout = rels(&[("slideLayout", "../slideLayouts/slideLayout1.xml")]);
    for (index, slide) in deck.slides.iter().enumerate() {
        let n = index + 1;
        let file = format!("slides/slide{n}.xml");
        add(
            &format!("ppt/{file}"),
            &slide_xml(slide).map_err(|e| format!("第 {n} 页，{e}"))?,
        )?;
        add(&format!("ppt/slides/_rels/slide{n}.xml.rels"), &layout)?;
        types.push_str(&format!(
            r#"<Override PartName="/ppt/{file}" ContentType="{MIME}.slide+xml"/>"#
        ));
        ids.push_str(&format!(
            r#"<p:sldId id="{}" r:id="rId{}"/>"#,
            index + 256,
            n + 1
        ));
        targets.push(file);
    }
    types.push_str("</Types>");
    add("[Content_Types].xml", &types)?;
    let mut links = vec![("slideMaster", "slideMasters/slideMaster1.xml")];
    links.extend(targets.iter().map(|file| ("slide", file.as_str())));
    add("ppt/_rels/presentation.xml.rels", &rels(&links))?;
    add(
        "ppt/presentation.xml",
        &format!(
            r#"<p:presentation xmlns:p="{P}" xmlns:r="{R}">
<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
<p:sldIdLst>{ids}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000" type="screen16x9"/>
<p:notesSz cx="6858000" cy="9144000"/></p:presentation>"#
        ),
    )?;
    Ok(zip.finish().map_err(|e| e.to_string())?.into_inner())
}
