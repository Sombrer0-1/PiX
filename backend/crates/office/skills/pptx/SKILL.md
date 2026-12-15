# PowerPoint 演示文稿

使用 Office 工具处理 `.pptx`。修改已有演示文稿时另存新文件，保留现有母版、图片和备注。

## 新建

调用 `office_create`，例如

```json
{"output":"项目进度.pptx","content":{"slides":[{"title":"项目进度"},{"title":"本周成果","bullets":["完成两轮测试","修复登录问题"]},{"title":"下一步","body":"周五进行验收。"}]}}
```

生成 16:9 宽屏演示文稿。`slides` 接受 1 到 200 页。每页填写单行 `title`，可选 `body` 或 `bullets` 之一。标题最多 100 字，正文最多 12 行或 12 个单行项目，每行最多 320 字。长内容宜分成多页。

## 读取和编辑

先调 `office_read`，参数如 `{"path":"项目进度.pptx","offset":1,"limit":10}`。`slides[].index` 对应演示顺序，`shapes[].index` 对应该页文本框或表格单元格的编号，均从 1 起。图片不计入文本框编号。用 `offset` 翻页。

调用 `office_edit`，例如

```json
{"path":"项目进度.pptx","output":"项目进度修订.pptx","operations":[{"action":"replace_text","slide":2,"shape":2,"find":"两轮","replace":"三轮"},{"action":"set_font","slide":2,"shape":1,"font":"微软雅黑","size":30,"bold":true,"italic":false,"color":"185B77"}]}
```

`find` 需要在目标文本框内唯一匹配，查找与替换使用不含制表符的单行文本。跨样式替换时新文字沿用起始文字的格式。`set_font` 作用于整个文本框，至少传一个字体字段。`size` 为整数磅值，`color` 为不带井号的六位 RGB 值。

## 检查与交付

用 `office_validate` 检查 `{"path":"项目进度修订.pptx"}`，再读回核对页序和文字。需要 PDF 时可调 `office_render`，参数如 `{"path":"项目进度修订.pptx","output":"项目进度修订.pdf"}`。交付时用 `publish_file` 发布用户需要的文件，例如 `{"path":"项目进度修订.pptx"}`。
