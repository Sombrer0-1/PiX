# Word 文档

使用 Office 工具处理 `.docx`。按用户提供的内容和顺序写入，编辑时保留原稿并另存。

## 新建

调用 `office_create`，例如

```json
{"output":"周报.docx","content":{"paragraphs":[{"text":"项目周报","style":"title","align":"center"},{"text":"本周进展","style":"heading1"},"完成两轮测试。",{"text":"附录","style":"heading2","page_break_before":true}]}}
```

`paragraphs` 接受 1 到 2000 个字符串或带 `text` 的对象。样式可选 `normal`、`title`、`heading1` 到 `heading3`，对齐可选 `left`、`center`、`right`、`justify`。对象可使用下列字体字段。

## 读取和编辑

先调 `office_read`，参数如 `{"path":"周报.docx","offset":1,"limit":20}`。按返回的 `paragraphs[].index` 定位正文段落，编号从 1 起，包含空段落和表格单元格内的段落。可增大 `offset` 继续读取。

调用 `office_edit`，例如

```json
{"path":"周报.docx","output":"周报修订.docx","operations":[{"action":"replace_text","paragraph":3,"find":"两轮","replace":"三轮"},{"action":"set_font","paragraph":2,"font":"微软雅黑","size":16,"bold":true,"italic":false,"color":"185B77"}]}
```

按顺序执行操作。`find` 需要在该段落内唯一匹配，查找与替换使用不含制表符的单行文本。跨样式替换时新文字沿用起始文字的格式。`set_font` 作用于整段，至少传一个字体字段。`size` 为整数磅值，`color` 为不带井号的六位 RGB 值。

## 检查与交付

用 `office_validate` 检查 `{"path":"周报修订.docx"}`，再读回核对修改。需要 PDF 时可调 `office_render`，参数如 `{"path":"周报修订.docx","output":"周报修订.pdf"}`。交付时用 `publish_file` 发布用户需要的文件，例如 `{"path":"周报修订.docx"}`。
