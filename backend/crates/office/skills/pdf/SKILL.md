# PDF 文档

用 `office_validate` 检查结构和页数，再用 `office_read` 按页提取文字。`offset` 从 1 开始，`limit` 最大 100。文字可能因字体编码或排版而缺失、错序。扫描页需要 OCR，空文本不能证明页面空白。结构和文本检查不能确认视觉排版。

```json
{"path":"原稿.pdf","offset":1,"limit":3}
```

用 `office_edit` 选页拆分或重排并另存。页码从 1 开始，按数组顺序输出，不能重复。要生成多个文件，分别使用不同输出路径。

```json
{"path":"原稿.pdf","output":"节选.pdf","operations":[{"action":"select_pages","pages":[3,1]}]}
```

合并时，`merge` 按 `sources` 顺序将最多 3 个 PDF 追加到主文件之后，输入合计不超过 32 MiB。可以在合并后再执行 `select_pages`，此时按合并后的页码选择。

```json
{"path":"正文.pdf","sources":["附录.pdf"],"output":"合并.pdf","operations":[{"action":"merge"}]}
```

不支持加密文件、直接改写 PDF 正文、拆合带表单或签名的文件。选页与合并只保留页面内容，不保证书签、附件、文档元数据和交互链接。要生成新 PDF，可用 `office_render` 将 Office 文件转换为 PDF。

交付前用 `office_validate` 核对结果页数，用 `office_read` 抽查首尾页及拼接位置，再用 `publish_file` 发布需要下载的副本。

