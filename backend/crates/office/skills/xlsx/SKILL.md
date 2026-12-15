# XLSX 工作簿

先用 `office_read` 读取工作表名称、行号和单元格坐标。省略 `sheet` 取首张表。按行分页，`offset` 从 1 开始，`limit` 最大 100。空白行可能省略，日期可能是 Excel 序列号。以返回的实际坐标为准。

```json
{"path":"报表.xlsx","sheet":"数据","offset":1,"limit":20}
```

用 `office_create` 创建一个或多个工作表。单元格接受字符串、数字、布尔值、null 和公式对象。带前导零的编号及超过 15 位的整数用字符串。普通字符串即使以等号开头也按文本保存。只有明确需要计算时才写公式，不把外部文本转作公式。

```json
{"output":"报表.xlsx","content":{"sheets":[{"name":"数据","rows":[["编号","数量","金额"],["001",2,{"formula":"B2*10"}]]}]}}
```

用 `office_edit` 另存副本。`set_cell` 使用 A1 坐标，`value` 为 null 时清空单元格。`append_rows` 从末行之后追加，不自动扩展表对象、图表或筛选范围。不要覆盖合并区域的非首格、数组公式、共享公式或受保护工作表。

```json
{"path":"报表.xlsx","output":"修改.xlsx","operations":[{"action":"set_cell","sheet":"数据","cell":"B2","value":3},{"action":"append_rows","sheet":"数据","rows":[["002",5,{"formula":"B3*10"}]]}]}
```

编辑会清除整本工作簿的公式结果缓存，避免跨表引用返回旧值。`office_read` 中的 `cached` 只表示已保存的结果。需要重算时，在支持转换的环境用 `office_render` 生成副本，保留原文件。转换可能改变格式。

```json
{"path":"修改.xlsx","output":"重算.xlsx"}
```

交付前用 `office_validate` 检查结构和 `uncached_formulas`，再用 `office_read` 核对改动及关键公式。计算未完成时说明限制。需要下载时用 `publish_file` 发布核对过的副本。

