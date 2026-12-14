"""Fixture run in an isolated workspace by the Rust transport test."""
from pathlib import Path
import sys

from docx import Document
from pptx import Presentation


if sys.argv[1] == "create":
    doc = Document()
    doc.add_paragraph("原段落")
    doc.save("original.docx")
    slides = Presentation()
    slides.slides.add_slide(slides.slide_layouts[0]).shapes.title.text = "保留标题"
    slides.slides.add_slide(slides.slide_layouts[1]).shapes.title.text = "待编辑"
    slides.save("original.pptx")
elif sys.argv[1] == "edit":
    paths = Path("uploads.txt").read_text(encoding="utf8").splitlines()
    doc = Document(paths[0])
    doc.paragraphs[0].runs[0].text = "改后段落"
    doc.save("edited.docx")
    slides = Presentation(paths[1])
    slides.slides[1].shapes.title.text = "改后标题"
    slides.save("edited.pptx")
else:
    assert Document("download.docx").paragraphs[0].text == "改后段落"
    slides = Presentation("download.pptx")
    assert len(slides.slides) == 2
    assert slides.slides[0].shapes.title.text == "保留标题"
    assert slides.slides[1].shapes.title.text == "改后标题"
