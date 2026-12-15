use quick_xml::escape::escape;
use roxmltree::Node;
use serde::Deserialize;

use super::{A, Patches, W, check_text, segments};

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Font {
    pub font: Option<String>,
    pub size: Option<u16>,
    pub bold: Option<bool>,
    pub italic: Option<bool>,
    pub color: Option<String>,
}

impl Font {
    pub(crate) fn validate(&self) -> Result<(), String> {
        if let Some(name) = &self.font {
            check_text(name, 80)?;
            if name.trim().is_empty() || name.contains(['\t', '\n']) {
                return Err("font 须为非空的单行字体名称。".into());
            }
        }
        if self.size.is_some_and(|n| !(1..=400).contains(&n)) {
            return Err("size 须为 1 到 400 的整数磅值。".into());
        }
        if self
            .color
            .as_ref()
            .is_some_and(|s| s.len() != 6 || !s.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err("color 须为不带井号的六位十六进制 RGB 值。".into());
        }
        Ok(())
    }

    pub(super) fn patches(&self, block: Node<'_, '_>, ns: &'static str) -> Result<Patches, String> {
        self.validate()?;
        if self.font.is_none()
            && self.size.is_none()
            && self.bold.is_none()
            && self.italic.is_none()
            && self.color.is_none()
        {
            return Err("set_font 至少需要一个字体属性。".into());
        }
        let mut patches = Vec::new();
        let mut previous = None;
        for (node, _) in segments(block, ns).filter(|(n, _)| n.has_tag_name("t")) {
            let run = node
                .parent_element()
                .filter(|n| n.has_tag_name((ns, "r")))
                .ok_or("只能设置普通文本的字体。")?;
            if previous == Some(run) {
                continue;
            }
            previous = Some(run);
            if patches.len() >= 4096 {
                return Err("选定范围内的文本片段过多。".into());
            }
            let old = run.children().find(|n| n.has_tag_name((ns, "rPr")));
            let pos = run.first_child().ok_or("文本片段缺少内容。")?.range().start;
            let range = old.map(|n| n.range()).unwrap_or(pos..pos);
            patches.push((range, self.properties(run, old, ns)?));
        }
        if patches.is_empty() {
            return Err("选定范围内没有可编辑的文本。".into());
        }
        Ok(patches)
    }

    // Preserve language, links, extensions and unrelated style fields. DrawingML
    // stores size/bold/italic on rPr, while Word uses child elements.
    fn properties(
        &self,
        run: Node<'_, '_>,
        old: Option<Node<'_, '_>>,
        ns: &str,
    ) -> Result<String, String> {
        let scope = old.unwrap_or(run);
        let prefix = scope
            .namespaces()
            .filter(|decl| decl.uri() == ns)
            .find_map(|decl| decl.name());
        let alias = if ns == W { "w" } else { "a" };
        let prefix = prefix.unwrap_or(alias);
        if prefix.len() > 64
            || scope
                .lookup_namespace_uri(Some(prefix))
                .is_some_and(|uri| uri != ns)
        {
            return Err("不支持该字体属性的 XML 命名空间前缀。".into());
        }
        let xml = run.document().input_text();
        let mut start = format!("<{prefix}:rPr");
        if scope.lookup_namespace_uri(Some(prefix)).is_none() {
            start.push_str(&format!(r#" xmlns:{prefix}="{ns}""#));
        }
        let mut children = Vec::new();
        if let Some(old) = old {
            let range = old.range();
            let raw = &xml[range.clone()];
            let length = old
                .first_child()
                .map(|n| n.range().start - range.start)
                .or_else(|| raw.rfind("</"))
                .unwrap_or(raw.len());
            let tag = raw[..length].trim_end_matches('>').trim_end_matches('/');
            // Keep namespace declarations and other attributes verbatim.
            let name_end = tag.find(char::is_whitespace).unwrap_or(tag.len());
            let mut cursor = range.start + name_end;
            for attr in old.attributes() {
                if ns == A
                    && attr.namespace().is_none()
                    && match attr.name() {
                        "b" => self.bold.is_some(),
                        "i" => self.italic.is_some(),
                        "sz" => self.size.is_some(),
                        _ => false,
                    }
                {
                    start.push_str(&xml[cursor..attr.range().start]);
                    cursor = attr.range().end;
                }
            }
            start.push_str(&xml[cursor..range.start + tag.len()]);
            for node in old.children() {
                let name = if node.tag_name().namespace() == Some(ns) {
                    node.tag_name().name()
                } else {
                    ""
                };
                children.push((name, xml[node.range()].to_owned()));
            }
        }
        let mut changes = Vec::new();
        if ns == W {
            if let Some(name) = &self.font {
                let value = escape(name);
                changes.push(("rFonts",format!(r#"<{prefix}:rFonts {prefix}:ascii="{value}" {prefix}:hAnsi="{value}" {prefix}:eastAsia="{value}" {prefix}:cs="{value}"/>"#)));
            }
            for (key, value) in [
                ("b", self.bold),
                ("bCs", self.bold),
                ("i", self.italic),
                ("iCs", self.italic),
            ] {
                if let Some(value) = value {
                    changes.push((
                        key,
                        format!(r#"<{prefix}:{key} {prefix}:val="{}"/>"#, u8::from(value)),
                    ));
                }
            }
            if let Some(color) = &self.color {
                changes.push((
                    "color",
                    format!(r#"<{prefix}:color {prefix}:val="{color}"/>"#),
                ));
            }
            if let Some(size) = self.size {
                for key in ["sz", "szCs"] {
                    changes.push((
                        key,
                        format!(r#"<{prefix}:{key} {prefix}:val="{}"/>"#, size * 2),
                    ));
                }
            }
        } else {
            for (key, value) in [("b", self.bold), ("i", self.italic)] {
                if let Some(value) = value {
                    start.push_str(&format!(r#" {key}="{}""#, u8::from(value)));
                }
            }
            if let Some(size) = self.size {
                start.push_str(&format!(r#" sz="{}""#, size * 100));
            }
            if let Some(color) = &self.color {
                children.retain(|(k, _)| {
                    !matches!(
                        *k,
                        "noFill" | "gradFill" | "blipFill" | "pattFill" | "grpFill"
                    )
                });
                changes.push(("solidFill",format!(r#"<{prefix}:solidFill><{prefix}:srgbClr val="{color}"/></{prefix}:solidFill>"#)));
            }
            if let Some(name) = &self.font {
                for key in ["latin", "ea", "cs"] {
                    changes.push((
                        key,
                        format!(r#"<{prefix}:{key} typeface="{}"/>"#, escape(name)),
                    ));
                }
            }
        }
        // Insert newly requested elements in schema order without reordering
        // unknown siblings or moving embedded markup.
        let order = if ns == W {
            "rStyle rFonts b bCs i iCs caps smallCaps strike dstrike outline shadow emboss imprint noProof snapToGrid vanish webHidden color spacing w kern position sz szCs"
        } else {
            "ln solidFill noFill gradFill blipFill pattFill grpFill effectLst effectDag highlight uLnTx uLn uFillTx uFill latin ea cs"
        };
        let rank = |name: &str| {
            order
                .split_whitespace()
                .position(|k| k == name)
                .unwrap_or(usize::MAX)
        };
        for (key, value) in changes {
            children.retain(|(name, _)| *name != key);
            let priority = rank(key);
            let idx = children
                .iter()
                .position(|(name, _)| !name.is_empty() && rank(name) > priority)
                .unwrap_or(children.len());
            children.insert(idx, (key, value));
        }
        start.push('>');
        for (_, child) in children {
            start.push_str(&child);
        }
        start.push_str(&format!("</{prefix}:rPr>"));
        Ok(start)
    }
}
