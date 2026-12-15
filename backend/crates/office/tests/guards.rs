use office::{MAX_BYTES, ReadOptions, check_render_input, create, edit, read, validate};
use serde_json::json;
use std::io::{Cursor, Write};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

fn sample() -> Vec<u8> {
    create("docx", &json!({"paragraphs":["正文"]})).unwrap()
}

fn with_part(path: &str, part: &[u8]) -> Vec<u8> {
    let archive = sample();
    let mut src = ZipArchive::new(Cursor::new(archive)).unwrap();
    let mut out = ZipWriter::new(Cursor::new(Vec::new()));
    for n in 0..src.len() {
        out.raw_copy_file(src.by_index_raw(n).unwrap()).unwrap();
    }
    out.start_file(path, SimpleFileOptions::default()).unwrap();
    out.write_all(part).unwrap();
    out.finish().unwrap().into_inner()
}

#[test]
fn reject_untrusted_packages_before_editing() {
    let input = sample();
    validate("docx", &input).unwrap();
    assert!(read("pptx", &input, &ReadOptions::default()).is_err());
    assert!(validate("docx", &input[..input.len() - 8]).is_err());
    for bad in [
        with_part("word/vbaProject.bin", b"macro"),
        with_part("../paths.xml", b"<n/>"),
        with_part("word/fake.xml", b"<!DOCTYPE word><word/>"),
        with_part("word/fake.xml", b"<word><open>"),
        with_part("word/fake.xml", b"<word></word><another/>"),
    ] {
        assert!(validate("docx", &bad).is_err());
        assert!(
            edit(
                "docx",
                &bad,
                &[json!({"action":"replace_text","paragraph":1,"find":"正文","replace":"123"})],
                &[]
            )
            .is_err()
        );
    }
    let mut count = input;
    let n = count.len();
    count[n - 12..n - 10].copy_from_slice(&2001u16.to_le_bytes());
    assert!(validate("docx", &count).unwrap_err().contains("2,000"));
}

#[test]
fn reject_oversize_and_prevent_rendering_linked_content() {
    let mut oversized = with_part("word/extra.bin", b"content");
    let end = oversized
        .windows(4)
        .rposition(|b| b == b"PK\x01\x02")
        .unwrap();
    oversized[end + 24..end + 28].copy_from_slice(&((2 * MAX_BYTES + 1) as u32).to_le_bytes());
    assert!(validate("docx", &oversized).unwrap_err().contains("64 MiB"));
    let external=with_part("word/_rels/extra.xml.rels",br#"<Relationships><Relationship TargetMode="External" Target="https://example.invalid/"/></Relationships>"#);
    validate("docx", &external).unwrap();
    assert!(check_render_input("docx", &external).is_err());
}

#[test]
fn reject_bad_windows_and_oversized_operation_lists() {
    let sample = sample();
    for (offset, limit) in [(0, 1), (1, 0), (usize::MAX, 2), (1, 101)] {
        assert!(
            read(
                "docx",
                &sample,
                &ReadOptions {
                    offset,
                    limit,
                    sheet: None
                }
            )
            .is_err()
        );
    }
    assert!(edit("docx", &sample, &[], &[]).is_err());
    assert!(edit("docx", &sample, &vec![json!({}); 129], &[]).is_err());
}
