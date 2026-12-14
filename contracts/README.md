# PiX Lite Web v1

[openapi.json](openapi.json) 定义 HTTP 路由、请求、结果、错误码、口令 Cookie 和限额。[events.schema.json](events.schema.json) 定义 WebSocket 下行帧，使用相对引用复用 HTTP 数据结构。两个文件应放在一起。

## 如何修改协议

1. 修改对应 JSON。命令的 `type` 是唯一判别字段，`x-result` 指向成功响应的 `data` 类型。`x-pix` 中记录版本、限额、终态和密钥掩码。
2. 在根目录执行 `npm run sync:contracts`，更新并提交 `frontend/src/shared/protocol.ts`。Rust 编译时直接嵌入 `openapi.json`。仅需对照旧 TS 服务时使用 `node contracts/sync.mjs --check --legacy`，去掉 `--check` 才会同时生成旧服务源码。
3. 更新 [Rust 参数校验](../backend/crates/service/src/protocol.rs)、路由、命令处理、浏览器交互和行为测试。限额、响应和 WebSocket 帧也要与协议保持一致。
4. 运行 `npm run check:web` 和受影响的前后端测试。设置 `PIX_CHECK_LEGACY=1` 时，协议测试还会检查旧 TS 服务的依赖方向。

同步工具仅处理本项目使用的 JSON Schema 子集，包括本地命名引用、固定字段对象、字典、数组、枚举、字面值和联合类型。新增结构时同时更新生成与校验。前端页面状态、草稿、网络客户端、Node 流和 SDK 会话均在协议之外。

## 必须保持的行为

- 访问端用同源 Cookie 登录。健康检查不需要票据。浏览器传文件 ID，服务端检查当前会话与引用关系。下载返回原始字节，上传文件名通过 `X-Pix-Name` 编码传递。
- 客户端每次发送生成一次 `requestId`，使用当前 `sessionId`、`base`、正文和有序附件 ID。首次持久化用户消息后返回 202。相同请求重放返回 200，同 ID 不同内容返回冲突。网络中断后先查状态，再核对同一请求。
- WS 先发送 `ready`。客户端缓冲后续帧并获取快照。相同 `bootId` 只接受递增的 `seq`，旧帧丢弃。遇到缺号、重启或 `refresh` 时重新取快照。每个 `run` 帧是该轮的完整可见状态。
- 单次执行期间可以停止、回答和读取状态。审批要求显式回答。浏览器断开不终止执行。结束状态只结算一次。密钥回读只给状态或掩码，服务账号的真实路径不作为浏览器文件句柄。
- 空闲时，`set_model` 和 `set_thinking_level` 作用于指定会话并保存默认值。返回实际生效的模型和思考档位，保留会话 ID 和消息 head。切换后按新模型的支持列表展示思考档位。
- 快照和终态 run 帧可以带 `usage`，包含当前会话 Token 数、估算费用及上下文占用。没有读数时显示未知，普通增量帧沿用该会话最近的统计。

## 后端分层

[服务层](../backend/crates/service/src/lib.rs) 持有唯一执行位、请求收据、超时与停止优先级。它通过 [AgentCore](../backend/crates/agent-api/src/lib.rs) 调用内核。服务先准备附件，再调用 `execute`。收到 `Accepted` 后确认请求，收到进度事件后生成浏览器帧。待 `execute` 结束后裁决最终状态，调用 `finish` 落盘。

[内核](../backend/crates/agent-core/) 管理模型循环、历史索引、回答合并、上下文修复、重试和压缩。内核不发送 HTTP 响应，也不拥有浏览器连接。[server](../backend/crates/server/src/main.rs) 将内核、服务和存储装配在同一进程内，并负责退出清理。
