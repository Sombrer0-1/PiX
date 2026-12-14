# PiX Lite · Rust 后端重写与替换计划

**完成标准**　现有 Vue 网页直接连接 Rust 后端。Agent 内核与服务层可以独立开发、独立测试，运行时由一个 `pix-backend` 可执行文件在同一进程内装配，共用 Tokio 运行时。Windows 可开发，Linux 可部署，服务器运行后端无需 Node.js 或 Pi SDK。Bash、Python 和 Office 库仍按任务需要调用。

## 1. 替换范围

- 以 `PiX-lite` 分支的 `1681fea` 为行为基线。保留 [HTTP 与 WebSocket v1 契约](contracts/README.md)、现有 PiX 交互、单 Agent 和服务账户文件权限。CLI、桌面端、子 Agent、Team、Workflow、MCP 均不移植。
- 支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Gemini 及其兼容服务。保留内置模型目录、自定义地址、密钥、模型列表和能力映射。仅展示可用模型，其他专用协议的原配置保留，不自动改用别的模型。
- 继续读写本地 `auth.json`、`models.json`、`settings.json` 和 `pix-settings.json`，保留未知字段。Rust 在 Agent 数据目录下新建 `rust/web-sessions/` 和 `rust/web-files/`。首次启动显示空会话。旧会话和附件不导入、不改写，清理任务也不扫描旧目录。
- 保留 TS 源码供对照，移出默认构建、启动和部署流程。面向 2 GB 服务器，开发时就采用有界队列、流式文件传输、历史分页和取消清理，避免反复复制完整上下文。系统级性能优化另行安排。

## 2. 两名子代理负责开发

在 `backend/` 建 Cargo Workspace，成员放在 `backend/crates/`。网络层用 Axum，序列化用 Serde，上游 HTTP 用 Reqwest。服务层通过 Rust trait 和进程内事件调用内核，只有 `server` 组装具体实现。内核不依赖 Web 服务，两层之间不设网络接口。

| 负责人 | 写入范围 | 负责交付 |
| --- | --- | --- |
| 子代理 A · 内核 | `agent-api`、`agent-core`、`providers`、`tools` 及各自测试 | 进程内接口、模型适配、推理循环、工具策略与执行、重试、压缩、用量统计、会话记录与恢复 |
| 子代理 B · 服务 | `storage`、`service`、`server`、集成测试、工作区清单、锁文件、构建与部署入口、契约检查及 README | 配置和存储实现、附件、执行控制、鉴权、HTTP、WebSocket、进程装配、平台适配和默认后端替换 |
| 主代理 · 验收 | 原写者交还文件后的小范围修正 | 分派任务、确认接口、检查实际改动、独立验收、最终本地提交。缺失功能和大批量重构交回 A 或 B |

**交接以现有 [AgentCore](backend/src/agent/port.ts) 和 [服务接口](backend/src/service/ports.ts) 为起点。**

- A 定义 `agent-api`，包括执行事件、停止、回答、模型操作和存储接口。A 决定会话记录的内容与顺序，B 实现落盘。用户消息写入成功后 A 才发出 `accepted`。B 负责单任务准入、去重、超时和停止裁决，调用 A 的 `finish` 只写一次终态。
- A 管理当前模型、档位和工具调用。B 保存默认配置、准备附件、登记下载副本。A 的 `publish_file` 调用 B 注入的发布接口。浏览器只凭会话和文件 ID 下载。
- 两人各自向主代理汇报改动文件、测试结果和阻塞项。主代理给双方同步接口变更。B 统一更新 `Cargo.lock`，A 使用 `--locked`。各自只格式化负责的目录，测试使用独立临时目录和端口。

## 3. 执行顺序

| 阶段 | 子代理 A | 子代理 B | 主代理验收后再推进 |
| --- | --- | --- | --- |
| 1. 确定边界 | 从 `SessionBridge.promptWeb` 和 `createSoloSession` 追到 `packages/` 的实际调用，交付可编译接口 | 建立工作区，准备隔离配置、模拟模型服务和协议测试 | A 能脱离 HTTP 测内核，B 能用模拟内核测服务。确认接口后并行开发 |
| 2. 首次联调 | 实现流式对话、一次工具调用与回传、会话追加和恢复 | 装配真实 Rust 内核，接通登录、发送、事件、停止和重启 | 原网页能连续对话两轮，能停止后继续，能重启读回 |
| 3. 补齐功能 | 完成四种协议、思考档位、自动压缩与主动压缩（ACP）、串行工具和三种执行模式 | 完成设置、历史分页、上传下载、断线恢复、故障和退出处理 | 通过第 4 节功能验收。发现问题由对应子代理修复 |
| 4. 切换默认入口 | 核查模型资源和工具依赖，修复平台差异 | 更新根目录及后端命令、`contracts/` 检查、`.gitignore`、`deploy/pix-lite.service` 和使用说明 | 按新文档在 Windows 和 Linux 启动，确认后端进程无需 Node.js，复验原网页和回退流程 |

## 4. 验收与无人值守收尾

旧版 `npm --prefix backend run test:core`、`npm --prefix backend run test:service` 只验证 TS。B 依据 [端到端测试](backend/src/main/__tests__/web-e2e.test.ts)、[传输测试](backend/src/main/__tests__/web-transport.test.ts) 和 [Office 测试](backend/test/web-office.test.ts) 编写直接访问 Rust 的用例。主代理在原网页复验以下场景。

| 场景 | 通过条件 |
| --- | --- |
| 模型和设置 | 本地模拟上游逐协议验证分片、工具参数、重试与失败。同会话切模型和档位保留草稿、历史、会话 ID 和 `head`。核对下一轮真实发送的参数、新会话默认值及密钥回读脱敏 |
| 执行和恢复 | 首发落盘后返回 202，原请求重放返回 200，同 ID 异内容报冲突。断网不停止执行，重连恢复状态。停止与完成竞争只产生一个终态。进程中断后不自动重做工具操作 |
| 文件和权限 | 审批允许、拒绝、只读、无人值守和等待时取消均符合原行为。上传 Word、PPT，修改副本，下载重开并核对原件不变。拒绝跨会话下载，停止后无残留工具进程 |
| 替换和回退 | 运行期不加载旧 SDK。停掉 Rust 后可用旧版和原目录启动。两套服务不同时写共享配置，回退时保留 Rust 新资料 |

**真实模型只由主代理调用。** 仅用 OpenCode Go 订阅的 `opencode-go/deepseek-v4.1-flash`。按[内置模型目录](packages/ai/src/models.generated.ts) 核对地址 `https://opencode.ai/zen/go/v1` 和 DeepSeek 思考参数，用合成内容验证流式回答与工具回传。不上传用户文件和历史会话，不在日志中记录密钥。整次任务含重试合计不超过 **5 美元**。每次调用前按输入量和输出上限核算预算。无法确认订阅渠道或剩余预算时停止实测，禁止切换模型或渠道。

**环境和交付。** 使用隔离配置与测试目录。允许在 WSL Ubuntu 22.04 用户目录准备隔离 Rust 和 Office 环境，不操作云机。切换后从根目录运行 `cargo test --manifest-path backend/Cargo.toml --workspace --locked`、`npm run check:web`、`npm run build` 和 `npm test`。默认检查覆盖 Rust、现有网页和协议，旧版对照测试单独运行。

主代理自行裁决常规技术问题。遇到超出授权的操作，保留现场，继续其他工作，列明未验证项。无论结果如何，关闭本次启动的测试服务。验收通过后仅在本地提交本次改动，不推送。验收未通过则保留工作区并报告具体缺口。
