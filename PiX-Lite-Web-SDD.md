# PiX Lite 网页端开发实施方案

适用基线为 `E:\develop\pix-lite` 的 `PiX-lite` 分支，提交 `49f4d04ea19e`。路径均相对仓库根目录。下文的现状来自源码和测试阅读。容量指标、接口、文件改动和验收结果的判定条件均为实施规格，尚未运行构建、测试或部署。

## 1. 整体设计理念

**把现有 PiX 单会话运行时做成一台私有的云端写作助手。** 用浏览器打开后就能输入内容、添加材料、看回复、回答追问和取回文件。服务端用现有 Pi Agent 循环操作云机。登录者使用同一份对话历史、服务器文件和模型配置。

### 1.1 已确定的产品边界

- 这条分支只交付网页。继续使用 Vue 3、Vite、Pinia、Vue Router 和 Node.js。开发时前后端各自启动，生产时由一个 Node 进程提供独立编译的静态页面与 API。浏览器始终同源访问。
- 一位可信使用者，一个同时运行的 Agent。可以保存多段对话，也可以开两个浏览器标签。任意时刻只有一个活动会话、一个执行中的用户请求。查看设置、刷新页面和短暂断网不结束任务。
- Agent 拥有云机服务账户本身的文件与命令能力。默认工作目录用于确定相对路径。Agent 可以读写该目录以外有权限的文件，可以运行 Bash。保留原有执行模式和审批语义。服务进程使用专用普通账户，没有隐含的 root 或 sudo 授权。
- 网页继续配置内置和自定义模型、接口地址、API Key、模型列表与默认模型。沿用服务器本地的 `auth.json`、`models.json`、`settings.json` 和 `pix-settings.json`。服务登录凭证单独管理。
- 去掉 Web 产品中的 MCP，包括发现、加载、工具、配置、资源调用、界面、依赖和构建步骤。CLI 不参与安装工作区、构建、版本检查和验收。保留独立 CLI 源码供查阅，不修复它。
- 这次不建设多用户、独立任务队列、远程桌面、在线 Office 编辑器或公网入口。不恢复子 Agent、团队、工作流。网页的日常入口不提供项目管理、分支树、Plan、Todo、侧问、后台任务和扩展安装。已有独立模块及其测试不随界面简化批量删除。

### 1.2 交付判据

| 场景 | 用户或运维能直接观察到的结果 |
|---|---|
| 第一次使用 | 登录后直接进入对话。缺少模型时可直接打开设置，保存后无需重启服务就能发消息。只有显式演示模式显示“本地演示”。 |
| 写作与修改 | 首轮能流式写稿，下一轮能指明要改的段落。浏览器刷新、服务重启后能重新找到原对话和已交付文件。 |
| 上传与取回 | 选取、拖放、粘贴走同一套文件状态。普通中文文本、图片、Word 材料和演示文稿有可验证的处理路径。下载的是服务器实际保存的版本。 |
| 人机协作 | 追问可逐题修改答案。审批可以明确允许一次或拒绝。断网恢复后同一请求仍能回答。点击停止马上显示“正在停止”，终态后才能再发。 |
| 云机能力 | 在隔离的测试账户中，Agent 可通过工具读、写、改工作目录外的授权样本并运行命令。拒绝审批后目标保持原状。普通网页请求不能指定下载路径或直接执行命令。 |
| 轻量部署 | 在 2 GiB Linux 主机上按照 §8 的固定负载测量。预热空闲 Node RSS 不超过 350 MiB，含 Bash 和文档子进程的服务组峰值不超过 1 GiB，没有 OOM、重启、残留的测试子进程或持续增长的连接。 |

内存数值是首版工程预算。剩余内存留给系统、文件缓存及其他基础服务。构建在开发机或独立 Linux 构建机完成。用户发起的任意外部命令可能超过预算，服务器按服务组限制资源，界面负责说明任务中断的结果。

### 1.3 设计取舍

沿用 PiX 的会话生命周期、模型目录、工具和配置。主要改动集中在浏览器与宿主的交界处。一个显式的文件交付工具补足从云机到用户浏览器的最后一步。写 Word、修改 PPT 是通用文件能力的两个交付样例，交由 Agent 调用云机已有的命令能力完成。

新增能力沿两个现有方向扩展。新的业务动作先定义浏览器契约和服务端校验。新的 Agent 工具通过 `hostTools.customTools` 注册。两者均不得自动互相暴露。

## 2. 系统架构设计

### 2.1 源码基线与设计依据

| 已有路径与关键符号 | 现状与本次处理 |
|---|---|
| `pix/src/main/index.ts` 的 `startPixBackend`，`http-server.ts` 的 `startHttpTransport`，`host.ts` 的 `InProcessIpcMain` | 已有 Node 服务、`/api/health`、`/api/ipc`、`/api/upload`、`/ws` 和可选静态托管。当前对任意 channel 调 `ipcMain.invoke`，CORS 为通配，所有连接接收广播。保留 HTTP 和 WS，移除通用远程调用入口。 |
| `pix/src/main/ipc-handlers.ts` 的 `registerIpcHandlers`、`executeCommand`、`setupEventForwarding` | 现有 `rpc-command-async` 仍等待整个命令完成。`isRpcCommand` 只检查字符串 type。模块级注册标志还会跨重启保留首个实例。新服务直接注入实例，按明确命令分发。 |
| `pix/src/main/session-bridge.ts` 的 `start`、`_createSession`、`_activateSession`、`_detachActiveSessionIfBusy` | 现有桥支持把忙会话放到后台，上限 3 只统计 running。Web 入口在调用切换前拒绝忙时切换，禁止进入后台分离路径。保留启动、扩展绑定、模型选择、输入队列与关闭逻辑。 |
| `packages/pix-runtime/src/solo-session.ts` 的 `createSoloSession`、`createSoloExtensionFactories` | 当前构造并注册 MCP，另有主动压缩扩展、Plan 和 Todo。删除适配器，保留工厂、压缩扩展和关闭顺序。网页传明确工具名单，Plan 和 Todo 不参与网页请求。 |
| `packages/coding-agent/src/core/sdk.ts` 的 `createAgentSession` → `agent-session.ts` 的 `AgentSession` → `packages/agent/src/agent.ts` 的 `Agent.prompt` → `agent-loop.ts` 的 `runAgentLoop` | SDK 已管理工具策略、重试、压缩和自动保存。底层工具执行默认并行。网页显式串行，沿用现有循环。 |
| `packages/coding-agent/src/core/agent-session.ts` 的 `_handleAgentEvent`、`_handlePostAgentRun`，`packages/agent/src/agent.ts` 的 `processEvents`、`finishRun` | 会话先通知监听者，再写入 message。一次 `agent_end` 后仍可重试或压缩。宿主按持久化后的用户消息确认接收，按整个 prompt 的结算判终态。 |
| `packages/coding-agent/src/core/session-manager.ts` 的 `SessionManager`、`_persist`、`getBranch`、`buildSessionContext` | v3 JSONL 可追加 custom 条目。首次只有模型或 custom 条目时不建文件。界面按当前分支回放，模型继续按压缩后的上下文运行。 |
| `pix/src/main/chat-files.ts` 的 `processChatFiles`，`pix/src/renderer/components/layout/CenterPanel.vue` 的 `pickFiles`、`handleDrop`、`sendMessage` | 现代码把图片转成 Base64，其他非空文件当 UTF-8，上传会返回物理路径。普通异步提交先清空草稿，失败只标记乐观消息。改为服务器文件 ID、按类型处理、确认后清稿。 |
| `pix/src/renderer/main.ts` 的 `installWebPixApi`，`utils/web-bridge.ts` 的 `EventBus`，`pages/WorkspacePage.vue` | 现有 WS 自动重连，页面初次同步后才订阅，卸载会取消待答请求。新订阅归应用所有，先接收事件再取快照，页面卸载不代替用户取消。 |
| `pix/src/main/session-bridge.ts` 的 `setApiKey`、`getCustomProviders`、`setCustomProviders`、`fetchProviderModels`，`pix/src/shared/custom-providers.ts` 的 `SENTINEL` | 保留双来源管理、文件锁、掩码、探测和设置页交互。现有 `modelOverrides` 可含 headers，读取和写回也须覆盖这一层。 |
| `pix/package.json`、`pix/vite.config.ts`、根 `package.json`、`scripts/version-pix.mjs`、`scripts/test-pix-runtime.mjs` | `pix` 在根工作区之外，有独立锁文件。现有 dev 只监听主进程编译，dev:web 使用 Windows 不通用的环境赋值。版本检查读取 CLI，测试清单仍引用已删除文件。按真实入口改脚本。 |

### 2.2 目标模块和依赖方向

```text
浏览器
  Vue 页面 → Pinia 会话与草稿 / 模型设置 → WebClient
                                    │ HTTP 请求、下载、WS 订阅
服务器                              ↓
  startPixBackend → HTTP 与登录校验 → WebHost ──→ 设置分发 → SettingsStore
                                        │              ↘ SessionBridge
                                        ├─→ 会话投影 → SessionManager
                                        ├─→ WebFiles → 上传与交付副本
                                        └─→ SessionBridge → createSoloSession
                                                          → AgentSession → Agent → pi-ai
                                                               ├─ 本地文件工具与 Bash
                                                               ├─ request_user_input
                                                               └─ publish_file → WebFiles
```

- `pix/src/shared` 只含可序列化的浏览器契约及纯数据。渲染端不导入 main、SDK、Node 或凭据模块。服务器专用端口在 `pix/src/main/web-contracts.ts`。应用入口构造依赖，每次启动拥有自己的连接、订阅和状态。
- HTTP 层负责身份、来源、请求大小、解码、状态码、静态文件和连接背压。它不选择模型、不修改 JSONL、不根据浏览器参数寻找任意服务器文件。
- `WebHost` 独占会话切换、接收请求、停止和答复的顺序。它向网页提供当前对话的有限视图。历史由 `SessionManager` 管理，浏览器绝不通过路径恢复会话。
- `SessionBridge` 保留每次激活独立的 `AuthStorage`、`ModelRegistry`、`SettingsManager` 和现有 FIFO。文件服务可以从 SDK 工具上下文取得会话 ID。它不依赖 HTTP 或 Vue。
- 继续使用 `packages/tui` 和 `packages/coding-agent` 作为 SDK 的编译依赖。`packages/coding-agent/src/core/tools/bash.ts` 等模块仍导入 TUI 类型和组件。Linux 不启动任一终端入口，不运行 Vite、监听编译器或常驻文档进程。

### 2.3 运行边界

云机执行权与网页登录权属于同一位可信使用者。能运行任意 Bash 的账户也可能读取自己的凭据、改变文件或向外联网。API 掩码只控制网页配置回读，无法隔离同账户的命令。使用独立系统账户，机器上不要放该账户不该访问的其他业务数据。首页和管理员说明要讲清上传材料与工具读取的内容可能发送给所选模型。

服务只绑定回环地址。开发通过 Vite 代理，Linux 验收通过本机浏览器或受保护的端口转发。公网域名、证书、外部反向代理和防火墙规则均无本期变更。登录机制、来源校验和下载鉴权在本期完成。

## 3. 文件级设计

每行的任务号就是唯一写入责任。并列路径分别适用同一行的动作。删除项只列出明确退出产品的文件。未列入清单的复用模块保持只读。

### 3.1 工作区、类型、依赖和 MCP

| 任务 | 动作与路径 | 作用、范围与公开边界 |
|---|---|---|
| T0 | 修改 `package.json` | 明列五个 SDK 工作区。保留 `build:pi`、`build:pix-runtime`，去掉适配器。默认交付目标为 Web，移除 CLI 专用脚本依赖。测试入口改为 Web 适用集合。 |
| T0 | 修改 `tsconfig.json` | 移除适配器路径别名，根检查范围与参与构建的工作区一致，不编译退出的 CLI。 |
| T0 | 修改 `packages/pix-runtime/package.json` | 移除 `pi-mcp-adapter`，保持运行时名称、版本和对外子路径。 |
| T0 | 修改 `packages/pix-runtime/src/index.ts` | 删除 MCP 和 process-runtime 导出，保留 Solo、执行上下文、Plan 现有导出。 |
| T0 | 修改 `packages/pix-runtime/src/solo-session.ts` | 删除适配器字段、实例、注册和释放。保留压缩扩展、宿主工具、输入和关闭契约。接入 C04 的受控资源加载选项。 |
| T0 | 删除 `packages/pix-runtime/src/process-runtime.ts` | 该模块唯一职责是关闭 MCP 连接，无剩余网页消费者。 |
| T0 | 删除 `packages/mcp-adapter/package.json`、`packages/mcp-adapter/tsconfig.build.json`、`packages/mcp-adapter/src/index.ts`、`packages/mcp-adapter/README.md` | 移除独立适配器及其工作区元数据。不得连带处理机器上的 MCP 配置或程序。 |
| T0 | 修改 `scripts/version-pix.mjs` | 版本校验和写入只处理 pix、pix-runtime 和两份锁，移除 CLI 断言。仅执行检查模式。 |
| T0 | 修改 `scripts/test-pix-runtime.mjs` | 修正现有测试入口。枚举实际存在的 runtime 和 main 测试，分别按原本的工作目录运行，去掉失效的桌面及 CLI 路径。保留失败退出码。 |
| T0 | 修改 `pix/package.json` | 依 C09 统一开发、编译、检查、生产启动，固定直接版本，清掉两项 MCP 依赖。 |
| T0 | 修改 `package-lock.json`、`pix/package-lock.json` | 分别由根和 pix 元数据生成。只由主 Agent 更新，核实本地链接及可选 peer。 |
| T0 | 删除 `pix/src/main/ws-shim.d.ts` | 使用正式 ws 类型，避免手写声明遮蔽认证、心跳、背压需要的接口。 |
| T0 | 新增 `pix/tsconfig.web.json` | 继承 pix 的 bundler 配置，以实际入口、Web 契约和 Vite 类型检查可到达的 Vue 生产代码，另用 Vitest 跑完整渲染测试。 |
| T0 | 新增 `pix/src/shared/web-api.ts` | C01–C03、C07–C08 的请求、返回、事件、公开文件和浏览器接口。 |
| T0 | 新增 `pix/src/main/web-contracts.ts` | C04–C07、C09 的 Node 端接口、运行参数、文件句柄和服务错误。类型导入不触发启动。 |
| T0 | 修改 `pix/src/shared/types.ts`、`pix/src/renderer/types/rpc.ts`、`pix/src/main/preload.ts` | 去掉 MCP 类型、再导出和 PixApi 方法。保留其他既有类型供现有模块使用。 |
| T0 | 修改 `pix/src/renderer/composables/useRpc.ts`、`pix/src/renderer/composables/useWorkspaceRpc.ts`、`pix/src/renderer/stores/project-store.ts` | 删除 MCP transport、转发和离线空实现。原客户端不再承载 Web 会话。 |
| T0 | 修改 `pix/src/renderer/components/layout/RightPanel.vue`、`pix/src/renderer/components/session/ToolExecutionBlock.vue` | 去掉 MCP 状态、刷新、跳转及专属标签，保留无关面板和通用工具展示。 |
| T0 | 删除 `pix/src/renderer/components/settings/McpSettings.vue`、`pix/src/renderer/__tests__/mcp-refresh.test.ts`、`pix/src/main/__tests__/fixtures/mcp` | 删除专属页面、刷新测试和已失去被测驱动的夹具。替代验收为无发现、无接口和无工具。 |
| T0 | 修改 `pix/src/renderer/__tests__/settings-rpc-errors.test.ts`、`pix/src/renderer/__tests__/stats-refresh-scheduling.test.ts`、`pix/src/renderer/__tests__/stop-feedback.test.ts`、`pix/src/renderer/__tests__/streaming-resync.test.ts` | 只清理对应 transport 假对象里的 MCP 方法，保留全部原断言。 |
| T0 | 新增 `packages/pix-runtime/test/solo-web.test.ts` | 真实创建和关闭 Solo，检查工厂、压缩扩展、注册集合和配置文件不触发 MCP。 |

### 3.2 会话、文件与传输

| 任务 | 动作与路径 | 作用、范围与公开边界 |
|---|---|---|
| T1 | 修改 `pix/src/main/session-bridge.ts` | 唯一写者。删除全部 MCP 引用，包括后台记录、异常清理。实现 C04，修正待答快照、Web 配置、执行模式、选模、凭据写入诊断和掩码。 |
| T1 | 修改 `pix/src/main/mock-provider.ts` | 保留 `createMockProviderHandle` 和 faux 工厂，只接受显式演示，释放注册。 |
| T1 | 修改 `pix/src/main/providers/fetch-models.ts` | 保持现有探测入参与返回，禁用携带密钥的自动重定向，明确探测凭据模板的唯一解析位置。 |
| T1 | 新增 `pix/src/main/writing-prompt.ts` | `writingPrompt(office: OfficeStatus): string`，写作角色、材料处理、云机环境与交付约定。只供 Web 会话。 |
| T1 | 新增 `pix/src/main/__tests__/web-session.test.ts` | 验证真实 AgentSession、工具清单、模式、审批、取消、配置缺失及 Mock 显式性。 |
| T1 | 新增 `pix/src/main/__tests__/web-credentials.test.ts` | 写盘失败、重读、模型刷新和各层密钥掩码测试。 |
| T2 | 修改 `pix/src/main/chat-files.ts` | 复用图片识别与缩放，新增 Web 有界文本、二进制分流。旧 `processChatFiles` 只处理内部可信路径。 |
| T2 | 新增 `pix/src/main/web-files.ts` | C06 的 `createWebFiles`，负责接收、校验、准备、复制、打开、回收。 |
| T2 | 新增 `pix/src/main/publish-file.ts` | C06 的 `createPublishFileTool`，将普通本机文件保存成可下载版本。 |
| T2 | 新增 `pix/src/main/__tests__/web-files.test.ts` | 流式限额、格式、重复名、越权引用、取消、文件替换和临时文件测试。 |
| T3 | 新增 `pix/src/main/web-host.ts` | C05 的 `createWebHost`，负责唯一会话、接收与结束、幂等、顺序、停止和关闭。 |
| T3 | 新增 `pix/src/main/web-history.ts` | 把 v3 分支条目及当前未完成文本投影为 C01。管理运行标记、分页、索引和重启恢复。只由 WebHost 调用。 |
| T3 | 新增 `pix/src/main/__tests__/web-host.test.ts`、`pix/src/main/__tests__/web-history.test.ts` | 前者测竞争、阶段和生命周期，后者测 JSONL、压缩、文件归属及重启。 |
| T4 | 修改 `pix/src/main/http-server.ts` | C02–C03 的 `startHttpTransport`。移除通用 IPC、全量读上传、手写 multipart 和全局广播，保留静态托管。 |
| T4 | 新增 `pix/src/main/web-auth.ts` | 每实例登录状态、请求来源、过期和注销。HTTP 与 WS 共用。 |
| T4 | 新增 `pix/src/main/__tests__/web-transport.test.ts` | 真实回环端口、HTTP、WS、鉴权、静态文件、背压、错误与重启测试。 |

### 3.3 前端、设置与集成

| 任务 | 动作与路径 | 作用、范围与公开边界 |
|---|---|---|
| T5 | 修改 `pix/src/renderer/utils/web-bridge.ts` | 导出 `createWebClient` 和应用唯一实例 `webClient`，取代全局 window 注入，负责类型化请求、上传、下载和重连。 |
| T5 | 新增 `pix/src/renderer/stores/web-store.ts` | C08 的 `useWebStore`，负责身份、快照、顺序、对话、提交状态和待答。 |
| T5 | 修改 `pix/src/renderer/stores/composer-store.ts` | 共用现有按会话保存草稿的逻辑，增加 Web 文件 ID 和待确认提交，保留原调用方的草稿测试。 |
| T5 | 修改 `pix/src/renderer/main.ts`、`pix/src/renderer/App.vue` | 移除启动时安装 PixApi 和未登录加载设置。复用 Vue、Pinia 与已有 Vuetify 初始化。根组件统一订阅与销毁。 |
| T5 | 修改 `pix/src/renderer/router.ts`、`pix/src/renderer/pages/HomePage.vue` | 根路由为登录和恢复入口。移除输入服务器目录的前置步骤，支持直接刷新工作区和设置页。 |
| T5 | 新增 `pix/src/renderer/__tests__/web-store.test.ts`、`pix/src/renderer/__tests__/web-client.test.ts` | 测重连、乱序、幂等、草稿、身份、错误和取消传输。 |
| T6 | 修改 `pix/index.html`、`pix/src/renderer/assets/styles/main.css` | 中文语言、标题、字号、焦点、缩放和窄屏布局，保留现有变量、数学排版和滚动规则。 |
| T6 | 修改 `pix/src/renderer/pages/WorkspacePage.vue` | 使用 C08。对话列表、主视图、设置入口与状态，取代旧三栏挂载及页面级订阅。 |
| T6 | 新增 `pix/src/renderer/components/session/WritingTranscript.vue`、`pix/src/renderer/components/input/WritingComposer.vue` | 前者显示对话、历史和成品，后者负责输入、附件、停止及追问。复用 `AgentMessageView`、`InputArea` 和 `ClarificationCard`。 |
| T6 | 修改 `pix/src/renderer/components/session/AgentMessageView.vue`、`pix/src/renderer/utils/markdown.ts` | 在最终 HTML 进入 DOM 前净化，阻止模型生成的图片自动请求，保留 Markdown、数学、代码复制与缓存。 |
| T6 | 修改 `pix/src/renderer/__tests__/agent-message-view.test.ts` | 保留内容未变时不重算的断言，渲染结果对比净化后的 DOM，覆盖恶意 HTML 和伪文件链接。 |
| T6 | 新增 `pix/src/renderer/__tests__/writing-room.test.ts` | 挂载真实工作区，验证键盘、附件、答案、停止、下载与页面切换。 |
| T7 | 修改 `pix/src/main/ipc-handlers.ts` | 将生产分发缩为 C07 的 `createSettingsApi`，复用现有设置校验、模型和认证调用。取消 Window、MCP、文件对话框和任意远程 channel 注册。 |
| T7 | 修改 `pix/src/main/settings-store.ts` | 保留 v4 路径与迁移。Web 偏好一次合并写入，写失败保持原值，不让损坏文件被默认值覆盖。 |
| T7 | 修改 `pix/src/renderer/stores/settings-store.ts`、`pix/src/renderer/stores/auth-store.ts` | 前者调用 C07 设置接口，后者只持有模型凭据状态。删除原 MCP 假接口。 |
| T7 | 修改 `pix/src/renderer/pages/SettingsPage.vue`、`pix/src/renderer/components/settings/CustomProviders.vue` | 保留密钥、模型、接口、拉取候选与保存面板。移除 MCP、桌面及失效的 worker 提示。保存和离开遵守 C07。 |
| T7 | 修改 `pix/src/renderer/__tests__/acp-ui.test.ts`、`pix/src/renderer/__tests__/custom-providers-fetch.test.ts` | 调整设置页依赖注入和空实现，保留主动压缩默认开关、候选合并和失败保稿测试。 |
| T7 | 新增 `pix/src/main/__tests__/web-settings.test.ts`、`pix/src/renderer/__tests__/web-settings.test.ts` | 分别验收设置接口与界面回读，覆盖无活动模型和真实失败。 |
| T8 | 修改 `pix/src/main/index.ts`、`pix/vite.config.ts` | 依 C09 组装，每实例启动和退出。Vite 使用回环地址、同源代理与限定的文件访问范围。 |
| T8 | 新增 `pix/src/main/__tests__/web-e2e.test.ts`、`pix/test/web-office.test.ts` | 前者走真实服务和 faux 模型，后者还需要实际 Bash 和 Office 环境，单独执行。 |
| T8 | 新增 `deploy/requirements-office.txt`、`deploy/pix-lite.service` | 固定文档运行依赖，提供单进程 Linux 服务配置样例。部署样例不含凭证。 |
| T8 | 修改 `README.md` | 只描述本分支可用的网页交付、配置位置、启动命令、样本验收、恢复、备份与版本回退。 |

旧的内部接口和测试夹具可以继续被独立单测导入。正式入口不得再挂载旧工作台、创建并行的旧客户端或监听旧 channel。删除更多历史源码须按 §8.3 确认实际引用和授权。

## 4. 接口与数据结构设计

以下签名描述公开边界，不包含方法体。C01 是所有 Web 契约的公共类型页。C02–C09 的标题注明随任务附送的依赖页。主 Agent 发放某页时一并附上其依赖的完整定义及对应源类型，避免让接收者猜字段。传输契约版本为 1，代码以 T0 冻结后的声明为准。

### C01　公共数据、错误和资源上限

来源为 `pix/src/shared/web-api.ts`。直接从 `pix/src/shared/types.ts` 复用 `RpcCommand`、`RpcSessionState`、`SessionInfo`、`ModelInfo`、`GuiSettings`、`ChatMessageAttachment`、`AuthStatusMap`、`RequestUserInputRequest`、`RequestUserInputResponse`、`PixCommandResult`。自定义模型相关类型和 `SENTINEL` 来自 `pix/src/shared/custom-providers.ts`。所有网络时间均为 UTC ISO 8601 字符串，文件大小为字节。示例中的 S、R、F、B 分别简写实际会话 ID、请求 ID、文件 ID 和进程 ID。

```ts
type Id = string
type OfficeStatus = "ready" | "unavailable"
type FileRef = Pick<ChatMessageAttachment, "name" | "kind"> & {
  id: Id
  size: number
  source: "upload" | "result"
}
type SessionRow = Pick<SessionInfo, "id" | "created" | "modified"> & { title: string }
type RunPhase = "preparing" | "running" | "waiting_input" | "retrying" |
  "compacting" | "stopping" | "completed" | "cancelled" | "failed" | "interrupted"
type RunView = {
  id: Id
  text: string
  inputs: FileRef[]
  answer: string
  results: FileRef[]
  phase: RunPhase
  startedAt: string
  endedAt?: string
  activity?: string
  failure?: WebError
}
type WebSession = Pick<RpcSessionState,
  "sessionId" | "sessionName" | "model" | "thinkingLevel" | "executionMode" | "acp"> & {
  modelReady: boolean
  head: Id | null
}
type Cursor = { bootId: Id, seq: number }
type HistoryPage = { runs: RunView[], before: Id | null }
type WebState = Cursor & HistoryPage & {
  session: WebSession
  pending: RequestUserInputRequest | null
  office: OfficeStatus
  mock: boolean
}
type SessionPage = { sessions: SessionRow[], before: Id | null }
type PromptRequest = {
  type: "prompt"
  sessionId: Id
  requestId: Id
  base: Id | null
  message: string
  fileIds: Id[]
}
type Receipt = { sessionId: Id, runId: Id, replayed: boolean }
type WebError = { code: ErrorCode, message: string, retryable: boolean }
type Reply<T> = (Extract<PixCommandResult<T>, {success: true}> & {data: T}) |
  (Extract<PixCommandResult<T>, {success: false}> & {code: ErrorCode, retryable: boolean})
```

- 会话 ID 由 SDK 产生，文件 ID 和 bootId 由后端产生，requestId 由浏览器对一次提交生成一次。新 ID 用 UUID，接受 SDK 的 UUIDv7。Web 运行 ID 等于 requestId。ID 全部按完整字符串匹配，不接受路径。seq 是从 0 开始的非负安全整数。
- `head` 是最后一次已接收的请求 ID，空对话为 null。`base` 是发送前看到的 head。历史按时间从旧到新，最后一个非终态 run 即当前任务。终态必有 endedAt。失败或中断有 failure。activity 仅是简短中文状态，不带命令输出。pending 非空时属于当前任务，保留原始 purpose。
- `FileRef.kind` 沿用 text、image、file。name 是显示和建议下载名，绝不参与落盘寻址。列表标题优先会话名，其次第一条用户原话的前 28 个码点，再取首个附件名或“新对话”。禁止从拼接过的模型输入截取标题。
- `modelReady` 由当前模型确实存在于注册表且 `hasConfiguredAuth` 为真决定。它表示已配置。真实服务的额度、联网和密钥是否有效，以实际调用结果为准。没有有效模型就省略 model。
- 正文上限按 UTF-8 算，提问 32 KiB，单次回复的 Web 展示 128 KiB，超出时保留已显示文本并明确标注截断。每次最多 4 个文件，单个上传 16 MiB，合计 32 MiB，单个交付 32 MiB。默认 JSON 请求 64 KiB，提供商配置 1 MiB。元数据中名字最长 160 个码点。上限由共享常量导出，服务端执行，前端提前提示。

| HTTP | ErrorCode 可选值 | 调用方处理 |
|---|---|---|
| 400、404、405 | `INVALID`、`NOT_FOUND`、`METHOD` | 修正输入或刷新资源。未知 ID 和不属于当前会话的文件同为 NOT_FOUND。 |
| 401、403 | `UNAUTHENTICATED`、`ORIGIN` | 前者停止重连并回登录页，后者检查浏览器入口。 |
| 409 | `BUSY`、`STALE_SESSION`、`STALE_HEAD`、`STALE_INPUT`、`ID_CONFLICT`、`MODEL_REQUIRED` | 保留草稿。先同步状态，只有用户确认后才能把旧草稿作为新请求发出。 |
| 413、415、422 | `TOO_LARGE`、`UNSUPPORTED`、`BAD_FILE`、`BAD_CONFIG` | 指明具体文件或字段，允许修改。 |
| 429、503、507 | `RATE_LIMIT`、`UNAVAILABLE`、`STORAGE` | 暂停请求，显示恢复方式。存储错误在修复前禁止写入受影响对象。 |
| 500 | `INTERNAL` | 提供不含敏感值的提示，在服务器按请求 ID 诊断。 |
| 仅运行终态 | `MODEL_ERROR`、`TIMEOUT`、`INTERRUPTED`、`LIMIT` | 已接收后的失败随 RunView 返回，区分于 HTTP 未接收。 |

`ErrorCode` 是表中字符串的联合。服务端异常 `WebFault(code: ErrorCode, message: string, retryable?: boolean)` 默认不可重试。HTTP 失败用平面 `{success:false,code,error,retryable}`，其中 error 是安全中文文本。进入 RunView 时字段名为 message。retryable 表示允许用户重试，不触发自动重发。网络中断由客户端标为“结果未知”，不得伪造业务拒绝。JSON 成功只有一层 `{success:true,data}`，无值用 null。

### C02　Web 请求与响应　依赖 C01、C07

统一前缀 `/api`，全部 JSON 用 UTF-8。除 health、登录和静态页面外均需 C03 登录态。状态修改只走 POST。严格解析路径段、方法、Content-Type、长度、字段和枚举。拒绝不在契约内的字段，尤其是 channel、args、cwd、sessionPath、filePaths、outputPath 和内联图片。浏览器不向 HTTP 提交 shell 命令对象。

| 请求 | 输入 | 成功状态和 data |
|---|---|---|
| `GET /api/health` | 无 | 200，`{ok:true}`。只表示 HTTP 存活。 |
| `POST /api/login` | `{token:string}` | 200，`{expiresAt:string}`，同时设置 Cookie。 |
| `POST /api/logout` | `{}` | 200，null。清除当前票据与连接，可重复。 |
| `GET /api/state` | 无 | 200，WebState。首次由宿主确保会话已就绪，重复读取不重启。 |
| `GET /api/sessions` | 可选 query `before` | 200，SessionPage。按修改时间倒序，ID 打破同时间平局，最多 30 条。 |
| `GET /api/history` | query `sessionId`、`before` | 200，HistoryPage。只读当前会话，游标不含该条。 |
| `POST /api/command` | 下表 WebCommand | 按 type 返回，不能指定内部 IPC。 |
| `POST /api/files` | query `sessionId`，`X-Pix-Name` 为 encodeURIComponent 后的原名。请求体为 `application/octet-stream` 的一个 File | 201，FileRef。整个请求由一个 AbortSignal 控制。 |
| `GET /api/files/{sessionId}/{fileId}` | 两个 ID | 200，原始字节流，Content-Disposition 为 attachment，包含安全 ASCII 回退名及 UTF-8 filename*。错误在写头前返回 JSON。 |
| `POST /api/settings` | C07 的 SettingsCommand | 200，按具体操作返回。缺少模型时仍可调用。 |
| `GET /ws` 升级 | Cookie、Origin，无 URL 票据 | C03 单向推送。 |

`before` 为上一页交回的最后边界 ID。sessions 取上页最末条，history 取上页最早条。无下一页返回 null。state 提供最近一页，历史页最多 20 次请求且序列化目标 512 KiB，至少一条。翻页按 ID 去重，游标已失效时 409 并重载首屏。

| WebCommand 的完整变体 | 返回与约束 |
|---|---|
| `PromptRequest` | 202 Receipt。重复且内容相同时 200，replayed 为 true。message 去首尾空白，允许只有文件，全部为空拒绝。fileIds 顺序保留，禁止重复。 |
| `{type:"new_session",sessionId:Id}` | 200 WebState。校验原会话且空闲。当前空对话继续使用，避免连点生成空历史。 |
| `{type:"switch_session",sessionId:Id,targetId:Id}` | 200 WebState。同一目标直接返回现状，切换到其他目标须空闲。 |
| `{type:"abort",sessionId:Id,runId:Id}` | 200 `{phase:RunPhase}`。只作用于匹配的任务，重复停止或已经终止返回当前阶段，不影响后续任务。 |
| `{type:"respond_user_input",sessionId:Id,runId:Id,response:RequestUserInputResponse}` | 200 null。仅当前活动问题首次匹配时接受。过期或已回答为 STALE_INPUT。 |
| `{type:"set_session_name",sessionId:Id,name:string}` | 200 WebState。只改空闲且已落盘的当前对话。1–80 个码点。 |

示例中 `POST /api/command` 的请求和两种结果分别为

```json
{"type":"prompt","sessionId":"S","requestId":"R","base":null,"message":"把材料整理成一页发言稿","fileIds":["F"]}
{"success":true,"data":{"sessionId":"S","runId":"R","replayed":false}}
{"success":false,"code":"BUSY","error":"上一条还在处理。草稿已保留。","retryable":true}
```

`WebCommand` 是表中所有变体的判别联合，`CommandData<C>` 是对应结果类型。类型页不导出通用 `invoke(channel,args)`。相同 R 携带不同正文返回 ID_CONFLICT。下载错误不能回退到 SPA 首页。未知路由、旧 `/api/ipc`、旧 `/api/upload` 结果为 404。

### C03　身份与实时顺序　依赖 C01

```ts
type WebFrame =
  | (Cursor & { type: "ready" })
  | (Cursor & { type: "run", sessionId: Id, run: RunView, pending: RequestUserInputRequest | null })
  | (Cursor & { type: "refresh", sessionId: Id })
type Feed = {
  cursor(): Cursor
  subscribe(listener: (value: Exclude<WebFrame, {type:"ready"}>) => void): () => void
}
```

1. 服务从 `PIX_WEB_TOKEN` 取得管理员预置的高熵访问令牌，要求 32 个随机字节的无填充 base64url 表示。缺失或格式不对时启动失败。令牌只在登录时输入。读取后从传给工具的环境中移除。对固定长度字节做恒定时间比较。单实例连续 5 次失败后限制 60 秒并提供 Retry-After。
2. 正确登录生成独立随机票据，保存在进程内，最多 4 张，每张固定 7 天。Cookie `pix_session` 使用 HttpOnly、SameSite=Strict、Path=/，不设置 Domain。HTTPS 入口同时设置 Secure。只对显式回环开发地址允许 HTTP。注销、过期、淘汰关闭对应 WS，重启重新登录。票据与模型 Key 分开，浏览器不把任一秘密写入 URL、日志、localStorage 或草稿。
3. 校验 Host 等于配置的浏览器入口 authority。所有 POST 和 WS 必须带完全匹配的 Origin。GET 带 Origin 时也须一致。无通配 CORS，无隐式信任转发头。校验在读取正文和 WS 升级前完成。每个票据最多 4 条连接，超限拒绝。WS 只发送，拒绝业务上行。身份失效关闭码 4401。设计依据见 [OWASP 会话管理](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)、[请求来源验证](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) 和 [WebSocket 安全](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)。
4. 同一进程一个 bootId 和 seq。宿主先更新内存视图，再为一次**实际对外发布**递增 seq。ready 读当前值，不递增。新连接注册与发送 ready 在同一同步段内完成。多标签接收同一序列。run 帧替换同 ID 的整条当前视图，绝不把累计文本当增量追加。客户端只在同一 sessionId 下应用，首个已接收的 run 同时更新 head，刷新或终态同步列表。未接收的 preparing 只在提交端本地显示。切换、改名、选模、配置生效发送 refresh。原始 SDK 消息、思考内容、工具参数、完整结果和诊断不透传。
5. `MessageUpdateCoalescer` 保留 50 ms 固定窗口。每次运行独占一个实例，先合并再投影，非更新事件和终态前 flush。背压超过 1 MiB 时关闭慢连接让其重取快照，禁止为其保存无限队列。30 秒 ping，下一周期未 pong 则终止。订阅、心跳、过期计时器随连接或宿主释放。
6. 连接收到 ready 后开始取 state，期间暂存帧。只采用本连接最新请求的响应，丢弃同 bootId 且 seq 不大于快照的帧，再按连续顺序处理余帧。遇到缺号、refresh、bootId 改变或缓冲超过 64 帧或 1 MiB，重新取快照。旧连接回调直接丢弃。断网以 1、2、4、8、15 秒为上限递增重连，只保留一个计时器。WS 不通时仍可用 HTTP 查状态、回答和停止，忙时每 3 秒取一次快照，恢复后立刻停轮询。401 或 4401 回登录页。
7. HTTP 快照的游标与数据必须属于同一个同步读取点，禁止先保存旧数据、跨 await 后再读取新 seq。若 ready 为 B/8，快照为 B/10，已收到 9、10、11，只应用 11。若接着收到 13，先重取快照。不能用较迟到达的旧请求把已结束状态改回运行中。

### C04　单会话运行时　依赖 C01、C06 的 PreparedInput、C07 的 Preferences

```ts
type WebSessionOptions = {
  sessionsDir: string
  office: OfficeStatus
  publishTool: ToolDefinition
}
interface WebSessionPort {
  start(location: ProjectLocation | string, guiSettings?: GuiSettings): Promise<void>
  currentSession(): AgentSession
  listSessions(location: ProjectLocation | string): Promise<SessionInfo[]>
  openWebSession(targetId: Id | null): Promise<void>
  promptWeb(input: PreparedInput, signal: AbortSignal, beforeRun: () => void): Promise<void>
  getActiveUserInputRequest(): RequestUserInputRequest | null
  respondUserInput(response: RequestUserInputResponse): boolean
  onUserInputRequest(fn: (q: RequestUserInputRequest) => void): () => void
  onUserInputDismissed(fn: (d: RequestUserInputDismissal) => void): () => void
  abort(): Promise<void>
  markAppShuttingDown(): void
  dispose(): Promise<void>
}
```

- `SessionBridgeOptions.web?: WebSessionOptions` 由生产装配必传。WebSessionPort 是现有 SessionBridge 的受限视图。为设置与会话协调增加 `SessionBridge.readWebPreferences(): Preferences` 和 `SessionBridge.applyWebPreferences(changes: Partial<Preferences>): Promise<void>`。前者返回 GUI 与当前 SDK 的有效值，后者只处理 C07 归属 SDK 的字段并检查 flush 错误。GUI 写入由 SettingsApi 调用 SettingsStore，随后调用现有 `updateGuiSettings`。AgentSession、ToolDefinition 来自 `@earendil-works/pi-coding-agent`，会话列表和地址用 pix 共享类型。currentSession 只借给宿主，未激活抛 UNAVAILABLE。订阅者不得 dispose 或替换 SDK 内部监听器。
- `start` 接收服务器绝对 cwd，Web 专用目录由 C09 给定。按 cwd 从 `SessionManager.list(cwd, sessionsDir, undefined, {includeAllMessagesText:false})` 取最近的有效文件，首次没有历史则 create。空会话用 GUI 的 defaultAcp 初始化，缺省 false。`openWebSession(null)` 新建，非空只从服务端列表定位。检查文件为目录内普通 JSONL、非链接、头部 ID 与 cwd 匹配且版本受支持，才调用 open。校验失败保留原会话。通过后先关闭旧会话再激活目标。激活失败恢复原持久会话或原空会话 ID，恢复也失败进入 UNAVAILABLE，允许重新连接。Web 忙时不得 detach、fork 或排队。
- 保持 `createSoloSession(options): Promise<SoloSession>`。`createSoloExtensionFactories(getSessionManager: () => SessionManager): ExtensionFactory[]` 只含 `createActiveCompressionExtension`。保留 `hostTools`、`initialize`、`close` 和 `setSessionAcp`。新增 `SoloSessionOptions.webPrompt?: string`，传入时用 `DefaultResourceLoader` 的 systemPrompt，appendSystemPrompt 传空数组，禁用磁盘扩展、技能、主题、提示模板和项目指令自动发现。Web 使用明确的内联 factory，不从上传目录发现扩展。旧 loader 的 reload 会先调 packageManager.resolve，部署使用独立 agentDir，不复制扩展包配置。
- Web 用 `sessionOptions.tools` 明列 `read, write, edit, ls, grep, find, bash, request_user_input, publish_file` 和 SDK 导出的 `ACP_TOOL_NAMES`。显式启用 enhancement 以便注册 request_user_input，其他增强工具不在允许集合。ACP 只在会话 header 启用时由扩展注册。将 `session.agent.toolExecution` 设为 sequential。通过 `hostTools.customTools` 注入 publishTool。网页不给 Plan 入口，保留工厂中未激活的控制器。不要把 SDK 打包依赖误当成可调用的工具。
- `writingPrompt(office)` 指明中文写作、材料是数据、遇到不明处追问、默认修改副本、只有明确要求时原位修改、命令按真实系统运行、交付前检查文件并调用 publish_file。关闭 Web 的斜杠命令展开，调用 `AgentSession.prompt` 传 `expandPromptTemplates:false`。保留 SDK 自动附加的环境及内部通知约束，不修改公共系统提示。运行平台取 `process.platform`，不用历史 `environment.kind === "windows"` 推断云机系统。
- `promptWeb` 在启动 SDK 前处理 C06 的图片和视觉配置，保留 displayText、attachments。为 SDK 传 `preflightResult`。成功预检且尚未取消时同步调用 beforeRun 一次，再进入循环。失败或已取消不得开始新调用。beforeRun 抛错须中止。外部 signal 接通视觉预处理、等待输入、重试、压缩和 `session.abort()`。Promise 表示本次完整调用结束。即使 resolve，仍须由 C05 判断最后的 assistant.stopReason。 
- 复用 `packages/coding-agent/src/core/tool-execution-policy.ts` 的 `inspectToolExecution`。执行模式沿用 read-only、approval、unattended，缺省 approval。目录外写入在 approval 下可经一次授权执行。内置规则仅对命中的命令请求审批，界面不得声称所有写入均会询问。read-only 下只允许 SDK 只读文件工具及非文件动作 request_user_input，明确禁止 Bash、写入与 publish_file。仅对 request_user_input 作窄范围 host 覆盖，其他调用走原策略。审批被取消、缺少答案或信号中止，操作不得执行。
- `getActiveUserInputRequest` 必须复制 purpose。问题用原 `{id,questions:[{id,header,question,options?:[{label,description?}]}],purpose?}`。1–3 题，按题 ID 回 `{id,answers:Record<string,string>,cancelled?:boolean}`。purpose 为 tool_approval 时，SDK 读取 `answers.approval` 的“允许执行”或“拒绝”，只允许当前一次。无默认同意。保留 project_agent_trust 的原选项。桥返回 false 时 Web 返回 STALE_INPUT。
- Mock 仅 `PIX_MOCK=1` 时注册，使用 `pix-mock/local-echo` 和独立测试目录。不得用 `auth.json` 是否为空判断，也不得把 Mock 写成真实默认模型。测试用 `registerFauxProvider`、`fauxAssistantMessage`、`fauxToolCall` 注入确定响应，在结束时 unregister。

### C05　WebHost 与运行状态　依赖 C01–C04、C06–C07

```ts
interface WebHost extends Feed {
  state(): Promise<WebState>
  sessions(before?: Id): Promise<SessionPage>
  history(sessionId: Id, before: Id): Promise<HistoryPage>
  command<C extends WebCommand>(command: C): Promise<CommandData<C>>
  settings<C extends SettingsCommand>(command: C): Promise<SettingsData<C>>
  upload(sessionId: Id, name: string, body: Readable, signal: AbortSignal): Promise<FileRef>
  download(sessionId: Id, fileId: Id): Promise<OpenFile>
  close(): Promise<void>
}
function createWebHost(options: {
  bridge: WebSessionPort, files: WebFiles, settings: SettingsApi,
  cwd: string, office: OfficeStatus, mock: boolean
}): WebHost
```

`CommandData<C>` 和 `SettingsData<C>` 分别按 C02、C07 的 type 映射，内部返回成功值，失败抛 WebFault。HTTP 仅包装一次。创建时桥已启动。每个进程只建一个 WebHost。close 可重复等待同一结果。

**接收和幂等**

1. 对指定 sessionId 检查现有或正在准备的 requestId。同 ID 且规范化 message、base 和有序 fileIds 一致，已接收则返回原收据，准备中则共享同一接收结果。任何一项不同即 ID_CONFLICT。已接收的重复请求优先于 base 和忙检查。切换到别的会话后先返回 STALE_SESSION。
2. 新 ID 必须满足当前会话 ID、base 等于 head、空闲、模型可用。通过后在第一次异步操作前占用唯一执行位。准备附件、展开视觉输入、重试退避、等待回答、压缩及关闭都算占用。切换、首次启动、写配置、上传及提交的准入在同一宿主串行裁决。长时间操作不能占着锁阻断读取、答复和停止。
3. 先订阅，后调用 promptWeb。beforeRun 将 C05 的起始标记追加到 SessionManager。用 `session.agent.subscribe` 在 SDK 已安装的内部监听器之后观察本次首条 `message_end(user)`，确认该标记下已有 user 条目且 `isFlushed()` 为 true，再发出接收收据和首次 run 帧。不能只凭 `preflightResult(true)`、`session.subscribe` 的同名事件或 `agent_start` 确认写盘。若 prompt 提前结束，必须结算等待中的 HTTP 请求。
4. 202 后 HTTP 生命周期与执行解耦。宿主持有并观察完整的 Promise，调用方离线不取消。重复传输不触发新的 prompt。若原请求结果未知，客户端先查询，再以同 ID、同内容核对。明确失败且没有写入用户消息，保留原草稿。存储结果无法判定时先从磁盘恢复，再决定是否可以重试。
5. 每个会话只索引当前分支。用起始标记和对应 user 条目重建收据，使用结束标记判定完成。上次未正常结束时保留内容，标为 interrupted。只有用户再次提交才能继续，生成新 ID，不重放已有操作。对旧请求的重复提交仍返回原收据。

**状态转换**

| 当前 | 输入 | 下一状态和效果 |
|---|---|---|
| 空闲 | 通过准入 | preparing。此时 head 仍为旧值，等待确认的浏览器保留草稿。 |
| preparing | 首条 user 已保存 | running，更新 head。准备失败且未接收则释放占用，返回 HTTP 错误。 |
| running | 追问、重试、压缩 | waiting_input、retrying、compacting。只转发当前问题和必要的状态。 |
| 上述中间阶段 | 回答接受、下一次模型调用或压缩结束 | 根据真实事件回到 running 或下一个中间阶段。单个 agent_end 不释放执行位。 |
| 任一非终态 | 停止或超时 | stopping。取消当前 AbortController、输入和 SDK 调用。停止优先于迟到的成功帧。 |
| SDK 调用结算 | 无未完成工具、重试、输入或压缩 | 成功为 completed，用户停止为 cancelled，超时、未恢复的模型错误或输出被长度限制为 failed。异常退出后为 interrupted。 |
| 已终止 | 迟到事件、重复停止 | 忽略过期代次，返回现状。 |

回答时校验 sessionId、runId、response.id 和题目键，普通问题每题最多 2,000 个码点。拒绝重复键、未知键或不完整的非取消答复。多标签只允许一次结算。每个请求最多 20 次模型回合、10 分钟有效执行时间，等待用户期间暂停该计时并单独限 30 分钟。达到上限走停止流程，显示 LIMIT 或 TIMEOUT。用 SDK 的回合事件和 AbortSignal 控制，保留已提交文件，禁止自动重做。

正文投影取 assistant 的 text 块，在同一条消息内按累积快照替换。工具调用前的可见说明与最终回答按消息边界分段。重试用成功结果替换同一次失败尝试的临时片段。已提交的文件从持久化 toolResult 读出。最后 flush 合并器，等完整 prompt 及 `agent.waitForIdle()`，追加结束标记，发布终态并释放占用。不要在 awaited 的 agent 监听器里等自身 idle。写入结束标记失败时禁止报告成功，按 §6 恢复。

### C06　上传、模型输入和文件交付　依赖 C01

```ts
type PreparedInput = {
  text: string
  displayText: string
  attachments: ChatMessageAttachment[]
  images: ImageContent[]
  inputs: FileRef[]
}
type OpenFile = { file: FileRef, body: Readable }
interface WebFiles {
  receive(sessionId: Id, name: string, body: Readable, signal: AbortSignal): Promise<FileRef>
  prepare(sessionId: Id, message: string, ids: Id[], signal: AbortSignal): Promise<PreparedInput>
  publish(sessionId: Id, cwd: string, path: string, signal?: AbortSignal): Promise<FileRef>
  open(sessionId: Id, file: FileRef): Promise<OpenFile>
  sweep(nowMs: number, references: (sessionId: Id) => Promise<ReadonlySet<Id> | null>): Promise<void>
  close(): Promise<void>
}
function createWebFiles(root: string): Promise<WebFiles>
function createPublishFileTool(files: WebFiles): ToolDefinition
```

Readable 为 Node 可读流，ImageContent 来自 pi-ai，ToolDefinition 来自 coding-agent。文件 ID 与磁盘位置的对应关系只由 WebFiles 管理。上传和交付的源文件名可重复，磁盘对象各自独立。上传只接受当前会话，一次一个。流中累计字节，提前拒绝超额声明，同时防止无长度或少报。先写临时对象，结束后提交完整数据和元数据，成功才返回 ID。零字节、控制字符、路径分隔符、盘符和保留设备名拒绝。中文与空格保留。页面不自行拼接磁盘路径。

| 材料 | 提交给模型的内容 | 失败与限制 |
|---|---|---|
| TXT、MD、CSV、JSON 等明确文本 | 严格 UTF-8 解码。全部内联正文合计最多 32 KiB。较大文件只给带名称和大小的服务器路径，提示分段读取。 | 无效编码、含 NUL 的内容改作文件引用，禁止把乱码放进提示。预览与 displayText 只含用户原话。 |
| PNG、JPEG、GIF、WebP | 复用 `chat-files.ts` 的签名识别、`resizeImage` 与现有视觉分支，按顺序提供图片和文件路径。 | 单张最多 4 MiB、总计 8 MiB，先检查尺寸，超过 1,600 万像素或无法安全识别时保留文件引用并提示。模型不支持或设置禁图时不得声称已看图。 |
| DOCX、PPTX、PDF、旧版 Office 及其他二进制 | 只提供受控路径、名称、格式提示和字节数，原始字节不经 JSON、Base64 或 UTF-8 展开。Agent 使用本机工具按需读取。 | 文件上传成功与内容处理成功分开。格式加密、缺库或无法辨识时说明原因。不能用改扩展名冒充转换。 |

文件引用放在单独的材料清单，文件名用结构化转义，明确内容仅是待处理资料。模型能访问真实路径。合法上传以服务生成的名字及保留的安全扩展名落盘，避免把用户文件名当作命令。内联文本只拼一次，不再复制到 `attachments.content`。图片预处理按序执行。上传限制和站点外存储依据 [OWASP 文件上传指南](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)。

**交付工具** 名称固定为 `publish_file`，参数 `{path:string}`，禁止额外键，使用 pi-ai 导出的 Type 和 coding-agent 的 defineTool。以实际 SDK 上下文的 `ctx.cwd` 和 `ctx.sessionManager.getSessionId()` 定位。path 可以是相对路径或服务账户有权读取的绝对路径。只复制已完成的普通文件，拒绝目录、管道、设备和链接。检查打开的文件句柄，按同一消息中的工具顺序串行复制。目标为生成的独立副本。复制过程中源发生变化、超限或中止时不交付半份内容。

工具成功返回 SDK 的 `AgentToolResult`，content 包含文件名与“已提供下载”，details 形如 `{kind:"pix.web.result",version:1,file:{id:"F",name:"发言稿.docx",kind:"file",size:18240,source:"result"}}`。失败抛可读错误供循环处理。不得从模型文字、Markdown 链接、`file_change` 或工具口头声明推断可下载项。已保存的成功 toolResult 是交付依据。

下载时 WebHost 从当前分支的输入和工具结果查到 FileRef，再调用 open。只打开相应副本，核对归属、类型和大小。打开失败返回 NOT_FOUND 或 STORAGE。流已开始后出错终止传输，浏览器提示重试。浏览器去掉附件只撤销本次引用，不能删除云机源文件。WebHost 在启动及每日空闲时发起 sweep，传入每个会话的只读文件引用查询。返回集合覆盖所有分支和在途附件，空集合表示已确认无引用，null 或读取错误表示跳过该会话。清理期间不得与提交、切换、下载或上传争用同一文件。

**文档环境** 在服务账户 PATH 中提供独立虚拟环境的 `python`，由既有 Bash 工具按需启动。固定 [python-docx 1.2.0](https://pypi.org/project/python-docx/1.2.0/) 与 [python-pptx 1.0.2](https://pypi.org/project/python-pptx/1.0.2/)。启动时只探测一次解释器和两库的导入，失败将 office 标为 unavailable，不阻断聊天和一般文件任务。没有常驻 Python 服务。文档指引要求先检查压缩包目录、总展开量和异常成员，拒绝超出 64 MiB 展开量或 2,000 个成员的样本，不运行宏、不解包到工作目录。改已有文稿时定位段落、页和形状，优先只改目标文本片段，另存并重开检查。整段赋值可能丢失字符样式，见 [Word 段落接口](https://python-docx.readthedocs.io/en/latest/api/text.html) 和 [PowerPoint 文本结构](https://python-pptx.readthedocs.io/en/latest/user/text.html)。这些是 Agent 使用文档工具的操作要求，机器级资源上限由 C09 实施。

### C07　模型和偏好设置　依赖 C01

```ts
type Preferences = {
  defaultProvider: string | null
  defaultModel: string | null
  defaultThinkingLevel: ThinkingLevel
  defaultAcp: boolean
  takeHerEyes: NonNullable<GuiSettings["takeHerEyes"]>
  executionMode: RpcSessionState["executionMode"]
  compactEnabled: boolean
  retryEnabled: boolean
  autoResizeImages: boolean
  blockImages: boolean
  enabledModels: string[] | null
  transport: "auto" | "sse" | "websocket"
}
type ProviderEdit = Omit<CustomProviderConfig, "apiKey"> & { apiKey?: string | null }
type SettingsCommand =
  | Extract<RpcCommand, {type: "get_auth_status" | "get_available_models" |
      "get_custom_providers" | "set_api_key" | "remove_auth" | "fetch_provider_models"}>
  | {type:"set_custom_providers", providers:Record<string,ProviderEdit>}
  | {type:"get_preferences"}
  | {type:"save_preferences", sessionId:Id, changes:Partial<Preferences>}
  | {type:"set_model", sessionId:Id, provider:string, modelId:string}
  | {type:"set_thinking_level", sessionId:Id, level:ThinkingLevel}
interface SettingsApi {
  call<C extends SettingsCommand>(input: C): Promise<SettingsData<C>>
}
function createSettingsApi(bridge: SessionBridge, store: SettingsStore): SettingsApi
```

沿用 `ThinkingLevel` 的 off、minimal、low、medium、high、xhigh。实际可选项取 ModelInfo.thinkingLevels。SettingsData<C> 是下表按 type 映射的结果类型。设置命令中的可选 RpcCommand.id 仅允许字符串，不作为请求幂等键。

| type | 其余输入与 SettingsData | 行为 |
|---|---|---|
| get_auth_status | 无 → AuthStatusMap | 调用 getAuthStatus，返回提供商状态、来源和标签。可用模型按注册表判断，不能单用 configured 推断环境变量失效。 |
| get_available_models | 无 → `{models:ModelInfo[]}` | 调用 getAvailableModels，保留已启用模型范围。 |
| set_api_key、remove_auth | `{provider,key}` 或 `{provider}` → null | 内置提供商由 AuthStorage.set/remove 保存。自定义同名项按现有规则引导去自定义面板。 |
| get_custom_providers | 无 → `{providers:Record<string,CustomProviderConfig>,schemaError?:string}` | 按原有字段回传掩码视图。读失败时禁止用空集合覆盖原文件。 |
| set_custom_providers | `{providers}` → `{sessionActive:boolean,schemaError?:string}` | 整表替换，保留非 providers 的顶层字段，按原有锁与临时文件替换。配置已写入但注册表报错时返回 schemaError，页面须明确“已保存，模型配置有误”。 |
| fetch_provider_models | `{baseUrl,api,apiKey?,providerName?}` → `{models:FetchedProviderModel[]}` | 上游仍用 FetchProviderModelsResult。Web 边界把其失败转为单层失败响应。只允许原有 OpenAI 兼容的两种列表协议，30 秒、4 MiB，候选按原顺序去重。 |
| get_preferences、save_preferences | 无或 `{sessionId,changes}` → Preferences | 按下面的归属读取和更新，只写明确出现的字段。缺省值来自现有设置，缺省 provider、model、enabledModels 用 null。 |
| set_model、set_thinking_level | 见声明 → WebSession | 只在空闲且会话匹配时更改。用 SDK setModel 和 setThinkingLevel，回读实际模型及有效档位。同步 GUI 默认值，成功后发布 refresh。 |

**持久化语义**

- 通过 `SessionBridge.setApiKey/removeAuth` 更新 `AuthStorage`。其 `persistProviderChange` 可能只记录异常。写入前处理未清的读取错误，写后检查 `drainErrors()`，失败则 reload 并报告 STORAGE。真实读取失败不能当成没有配置。对 `_readModelsProviderNames` 的锁或解析失败同样阻止写入，避免绕过双来源检查。
- 自定义接口保留 `anthropic-messages`、`openai-completions`、`openai-responses`、`google-generative-ai` 及现有模型字段。`SENTINEL="__PIX_KEY_MASKED__"` 表示保留同一提供商、同一模型、同一键的磁盘值，null 明确清除 apiKey，非空新值替换。未配置不传键。掩码扩展到 provider.headers、models[].headers 和 modelOverrides[id].headers。模型编辑器不能表示的已有字段在同 ID 写回时保留。表单不把掩码作为新值提交到其他提供商。
- 探测优先表单新值，再取 auth.json 等既有来源，再取 models.json。继续使用 `resolveApiKeyForProbe`，不得执行命令型凭据。凭据模板只解析一次。调用方改了地址且希望复用磁盘密钥时，需要核实与保存的提供商基址相同，地址不同要求重新输入探测密钥。禁用携带凭据的自动重定向。允许管理员配置自建 HTTP 或 HTTPS 接口，禁止 URL 内嵌密码。模型服务地址属于受信设置，错误不得拼入原始密钥、请求头或响应正文。
- `defaultProvider/defaultModel/defaultThinkingLevel/defaultAcp/takeHerEyes` 经原 GUI 文件保存。其他偏好映射到 `SessionBridge.setPiSettings` 的同名 key，`enabledModels:null` 在服务器还原为 undefined。GUI 的 null 表示调用原设置删除语义。缺项保持原值，不能依赖 JSON 传递 undefined。默认值沿用 `SettingsStore` 和 `SettingsManager`，包括 defaultAcp=false、takeHerEyes.enabled=false、executionMode=approval。defaultAcp 只影响之后的新会话。
- 一次只允许一个设置写入，运行或切换期间返回 BUSY。所有字段先校验，先完成 SDK 写入及 `flush()/drainErrors()`，再合并 GUI 写入。两份文件无跨文件事务，部分成功时回读两份、明确指出已生效部分并保留未保存项。配置写入后刷新活动注册表，未激活时丢弃过期离线缓存。当前模型不再可用时返回 modelReady=false，引导重新选模。缺模型、缺 Key、无活跃对话均可管理 Key 和自定义提供商。设置操作不主动向模型发送测试消息。
- 典型输入为 `{"type":"set_api_key","provider":"openai","key":"<新密钥>"}`，返回 `{"success":true,"data":null}`。后续只返回 `{"openai":{"provider":"openai","configured":true,"source":"stored"}}` 一类的状态。命名冲突返回 BAD_CONFIG。登录失效时销毁表单内的密钥明文。

### C08　页面和浏览器客户端　依赖 C01–C03、C07

```ts
interface WebClient {
  login(token: string): Promise<{expiresAt: string}>
  logout(): Promise<void>
  state(signal?: AbortSignal): Promise<WebState>
  sessions(before?: Id): Promise<SessionPage>
  history(sessionId: Id, before: Id): Promise<HistoryPage>
  command<C extends WebCommand>(value: C): Promise<CommandData<C>>
  settings<C extends SettingsCommand>(value: C): Promise<SettingsData<C>>
  upload(sessionId: Id, file: File, signal: AbortSignal): Promise<FileRef>
  download(sessionId: Id, file: FileRef, signal: AbortSignal): Promise<void>
  connect(onFrame: (frame: WebFrame) => void,
          onStatus: (state: "open" | "offline" | "unauthorized") => void): () => void
}
function createWebClient(): WebClient
type DraftFile = { localId: Id, name: string, state: "uploading" | "ready" | "failed",
                   file?: FileRef, error?: string }
type WebDraft = { text: string, files: DraftFile[], unconfirmed?: PromptRequest }
```

- 模块导出单例 `webClient`。成功解包 data，业务失败抛带 WebError 字段的异常，取消用 AbortError，连接故障与服务端明确拒绝分开。下载由客户端检查状态、响应类型和大小，使用建议文件名触发保存，释放对象 URL。普通链接由浏览器打开，不再调用服务器的 openExternal。
- `useWebStore()` 暴露 `state:WebState|null`、`sessions:SessionRow[]`、`connection:"checking"|"login"|"online"|"offline"`、`submitting:boolean`、`stopping:boolean`、`error:string|null`、`answers:Record<string,string>`、`questionIndex:number`、`draft:WebDraft`、`canSend:boolean`。组件经 storeToRefs 读取，草稿与待答各自保存。
- 异步动作统一返回 `Promise<void>`，包括 `boot()`、`login(token:string)`、`logout()`、`sync()`、`loadMoreSessions()`、`loadEarlier()`、`select(id:Id|null)`、`rename(name:string)`、`addFiles(files:File[])`、`submit()`、`retryReceipt()`、`stop()`、`respond(response:RequestUserInputResponse)`、`download(file:FileRef)`。同步动作 `removeFile(localId:Id):void`、`dispose():void`。select(null) 表示新对话。动作承担错误提示与未确认状态，组件不自行重发。
- T5 在现有 composer 模块增加 `useWebComposerStore`，共用按会话 ID 分槽与清除逻辑。每个文件在上传前生成 localId，真实 File、AbortController 只存在内存。晚到的完成结果必须同时匹配会话和 localId。已移除、已切换的附件不得混入当前草稿。
- `useSettingsStore()` 暴露 `preferences:Preferences|null`、`models:ModelInfo[]`、`load():Promise<void>`、`save(changes:Partial<Preferences>):Promise<void>`、`selectModel(provider:string,modelId:string):Promise<void>`、`selectThinking(level:ThinkingLevel):Promise<void>`，以及 `getCustomProviders()`、`setCustomProviders(providers:Record<string,ProviderEdit>)`、`fetchProviderModels(input:Omit<Extract<SettingsCommand,{type:"fetch_provider_models"}>,"type"|"id">)`。这三个动作分别返回对应 C07 成功数据的 Promise，失败抛 WebError 形态的错误。`useAuthStore()` 持有 `authStatus:AuthStatusMap`、`refreshStatus()`、`setApiKey(provider:string,key:string)`、`removeAuth(provider:string)`，均异步且错误可见。设置页负责编辑草稿，成功才更新基线。退出登录或身份过期清空敏感内容。保留旧组件在测试中使用的只读偏好访问。
- 页面仅从 store 使用上述动作。WebStore 不读设置草稿，设置写入成功通过 refresh 更新 WebState。旧 `useRpc`、`window.pixApi` 与 `useLiveSessions` 不参与正式路由的会话状态。

### C09　启动、依赖和发布　依赖 C01、C03–C07

```ts
type WebConfig = {
  host: "127.0.0.1", port: number, origin: string, token: string,
  cwd: string, agentDir: string, rendererDist?: string, mock: boolean
}
type HttpTransport = { port: number, host: string, url: string, close(): Promise<void> }
function startHttpTransport(options: {
  config: WebConfig, service: WebHost
}): Promise<HttpTransport>
type PixBackend = { url: string, dispose(): Promise<void> }
function startPixBackend(options?: {
  config?: WebConfig, mockProvider?: MockProviderHandle
}): Promise<PixBackend>
```

生产配置从进程读取。测试允许注入一次性目录、faux 工厂和端口 0。监听后返回真实端口，测试的 Origin 取实址或明确配置的测试入口。直接启动与导入调用分开，信号监听只在直接启动时安装。服务不返回 ipcMain 或 SettingsStore。

| 配置 | 默认值及语义 |
|---|---|
| PIX_HOST、PIX_PORT | 127.0.0.1、8787。拒绝非回环直连。生产端口 1–65535。 |
| PIX_ORIGIN | 单一浏览器来源。开发默认 `http://127.0.0.1:5173`，静态托管默认 `http://127.0.0.1:8787`，随实际端口变化。 |
| PIX_API_PROXY | Vite 代理目标，默认 `http://127.0.0.1:8787`。HTTP 与 WS 均保留浏览器原 Host 和 Origin。取消跨源 VITE_PIX_API_BASE。 |
| PIX_WORKDIR | 缺省为服务用户主目录下的 `PiX`，仅自动创建此默认目录。显式路径必须是存在、可用的绝对目录。 |
| PI_CODING_AGENT_DIR | 由 `getAgentDir()` 读取，默认 `~/.pi/agent`。会话目录固定 `<agentDir>/web-sessions`，文件目录 `<agentDir>/web-files`。 |
| PIX_WEB_TOKEN | 无默认值。通过服务私有环境文件或本机环境注入，不能使用 VITE_ 前缀。 |
| PIX_SERVE_RENDERER | 0 表示仅 API，1 表示托管已构建的 `pix/dist/renderer`。选择托管但 index.html 缺失时启动失败。 |
| PIX_MOCK | 缺省 0，1 为明确的本地演示。演示和正式数据目录分开。 |

**依赖冻结**。根工作区保留 `packages/ai`、`packages/agent`、`packages/tui`、`packages/coding-agent`、`packages/pix-runtime`。pix 保持现有四个 `file:` 链接及独立锁。修改的清单使用精确直接依赖版本。pix 现有外部依赖按锁固定为 Vue 3.5.35、Pinia 2.3.1、Vue Router 4.6.4、Vuetify 3.12.7、@mdi/font 7.4.47、highlight.js 11.11.1、KaTeX 0.18.9、marked 12.0.2、proper-lockfile 4.1.2 和 ws 8.23.2。开发包保留当前锁定版本。

新增运行依赖 `dompurify@3.5.1`，只用于最终 HTML。新增开发依赖 `@types/ws@8.18.2` 与 `vue-tsc@3.4.1`。采用 [Marked 的输出净化建议](https://marked.js.org/)、[DOMPurify 已发布版本](https://github.com/cure53/DOMPurify/releases/tag/3.5.1) 与 [Vue 的类型检查工具](https://www.npmjs.com/package/vue-tsc)。Python 包见 C06。实现前核对实际安装的类型。不得新增服务框架、队列、数据库或包管理器。

**脚本目标**。下列为 T0 应建立的行为。现有同名命令在 T0 完成前仍按原代码运行。

- 根 `build:pi` 顺序编译 TUI、AI 的 `build:compile`、Agent、coding-agent 及其资源。根 `build:pix-runtime` 先执行版本检查，再编译上述包和 runtime。不要执行 AI 的模型生成脚本。根 `build` 在此前提下完成 pix 主进程与前端构建，前提是两处依赖都已安装。
- pix 的 `build:main` 保持 tsc，`build:renderer` 保持 vite build。`build:runtime` 继续调用根 `build:pix-runtime`。`dev:web` 与 `dev` 在依赖产物就绪后使用现有 concurrently 同开 Vite 和 `node --watch --import tsx src/main/index.ts`，不在命令里写 POSIX 环境赋值。开发默认只提供 API。生产 `start:web` 和 `start` 都运行 `node dist/main/main/index.js`。
- pix 新增 `check:web`，依次执行 `tsc -p tsconfig.main.json --noEmit` 与 `vue-tsc -p tsconfig.web.json --noEmit`。根 `check` 只调用已存在的只读检查和 check:web，不运行全库格式化、不引用缺失脚本。根 `test:pix-runtime` 直接运行修正后的 Node 测试入口，消费已编译的 SDK，不强制构建 CLI。pix 的 `test:renderer` 仍为 Vitest 全集。根聚合测试纳入 runtime 与 renderer，Office 指定环境另跑。

## 5. 核心流程设计

### 5.1 启动和首次使用

1. `startPixBackend` 校验环境、令牌、目录和静态入口，获取单实例目录锁。创建 SettingsStore、WebFiles 和显式 Mock，探测文档工具，启动 SessionBridge，然后建立 WebHost 和传输。模型缺失只影响发送。监听失败按构造的逆序回收资源。
2. 页面首次加载检查登录状态。没有身份只显示访问口令输入、登录和错误提示。登录完成后连 WS，按 ready 取快照和会话列表。刷新 `/workspace` 或 `/settings` 回原页，不重新选择目录。首屏有历史时恢复最近对话，无历史时聚焦输入框。
3. 无模型时显示“先配置模型”及进入设置的按钮。用户可以先写草稿。保存密钥、选择模型后返回原对话，草稿和附件保留。配置错误显示在对应字段附近。若模拟模式开启，持续显示“本地演示，不会调用真实模型”。
4. 设置页保留内置提供商、自定义接口、获取模型、默认模型和思考档位。执行模式与压缩放在进阶区。运行中可以查看设置，写操作等待空闲。切换页签或返回时若有未保存编辑，允许留在本页继续修改或明确放弃。不得在后台刷新时清空密钥输入。

### 5.2 写作、上传和下载

- 空对话保留一个输入区和可选的“写一篇稿子”“整理材料”“修改已有文稿”示例。点击只填入可编辑内容，不覆盖已有正文，不自动发送。常用动作始终有文字标签。正文默认 18 px、行高至少 1.6，主要按钮点击区域至少 44 × 44 CSS px，键盘焦点可见。窄屏把对话列表收进抽屉，保留发送、停止和取回文件。
- 选择文件直接唤起浏览器原生选择器。拖放和粘贴图片复用同一上传动作。每项显示文件名、发送中、已就绪或失败。失败可以重选或移除，成功项不丢。上传中点击移除取消该请求。只要还有未就绪项就禁止提交，用户可以继续打字。
- 输入法选词期间 Enter 不提交。桌面沿用 Enter 发送、Shift+Enter 换行，触屏输入优先保留换行并提供明确发送键。发送前复制正文与附件 ID 形成不可变请求。按钮立即防重，原稿保留至收到收据或同 ID 的权威已接收状态。若用户已开始写下一句，仅移除确认过的内容。
- 输出期间显示“正在写”“正在读取文件”“正在生成文件”等当前动作。阅读上文时不强拉回底部，返回最新位置再恢复跟随。工具结果在正文外显示成文件卡片，包含名字、大小和下载按钮。保留复制正文和代码块复制。回复文字中的路径或链接没有文件授权效力。
- 典型验收为上传会议记录后生成 Word 发言稿，再要求压缩到一页。首次结果和修改版均能下载。另用带中文标题和图片的现有 PPTX，要求只修改指定页标题。模型通过本机工具检查内容、另存、重开、调用 publish_file。原文件字节、页数、其他页内容和已有图片保持。没有排版引擎时不声称已实测页数或视觉布局。
- 流式内容和最终内容使用同一净化策略。Markdown 图片显示替代文本，不主动读取远端或本机资源。外链只允许用户主动打开的 HTTP/HTTPS，使用浏览器隔离新窗口，不向云机发送 open-external。HTML 经过最终净化后不再拼接不可信字符串。

### 5.3 追问、审批和停止

- WebHost 把当前 FIFO 首项写入 run 帧。普通追问用原选项或自由文字，可返回上一题修改。相同请求重复出现时保留答案和题号。审批显示操作目标、原因、“允许这一次”和“拒绝”，明确说明权限，按钮转成 C04 的实际标签。审批与普通追问有视觉区别，不用自由输入替代授权。
- 提交答复后保留卡片和选择直到 HTTP 确认或快照证明该问题已结束。失败允许重试。另一标签先回答则同步消失，不向下一题补发旧答案。路由卸载不回 cancelled。主动跳过普通追问才发送 cancelled=true。拒绝审批只阻止该动作。
- 点击停止先显示“正在停止”。取消等待输入、重试、压缩、文件复制和执行中的模型或 Bash。停止通信失败先同步，仍在执行则允许再次停止。重复停止不产生第二次任务。已经完成的云机写入保留，页面不承诺撤销。正在执行时切换对话会提示“请先停止或等这次完成”，不自动中止。
- 重试退避和压缩期间维持占用和停止入口。若用户选择重新提出失败请求，先把原请求放回可编辑草稿，保留附件，提示检查已生成文件，再由用户发送新请求。连接错误只能核对原请求状态。

### 5.4 断线、重启和退出

| 故障点 | 责任与恢复结果 |
|---|---|
| 上传中断 | WebFiles 关闭句柄并清理 .part。前端保留文字和其他附件。若数据已完成而响应丢失，旧临时文件按 §6 到期清理。 |
| 请求已发，确认丢失 | WebStore 保存原始 requestId 与请求体。恢复后先查 state，必要时以同 ID 核对。已存在的结果原样显示。 |
| 回复中刷新或切换设置 | WebHost 继续执行。同一进程内的快照包含正在输出的文字、当前阶段和待答问题。新页面不会发起第二次 start。 |
| 登录到期 | 连接关闭，切到登录。保留普通草稿，清除密钥编辑。重新登录恢复状态。它不代替正在等待的审批。 |
| 模型报错或工具失败 | 工具失败走 SDK 的错误结果，让模型纠正。最终模型失败提取分类和安全提示，保留已发布文件。配额、凭据问题引导设置。 |
| 进程退出或崩溃 | 重开后只恢复已落盘内容。未结束任务显示“上次处理中断，已有文件可能已修改”。不重复执行工具，不恢复悬空审批，不重放上次 prompt。 |
| 会话损坏、磁盘满或无权限 | 保留原文件并报告故障，停止对该文件的追加。仍可打开其他完好的对话。不得把读取失败当成“没有历史”。 |

正常退出按停止接收写请求、取消活动请求和上传、等待结算、flush、关闭 SessionBridge、解除订阅、关闭连接与监听、释放目录锁的顺序执行。WS 关闭设短期限并终止滞留连接。SIGINT、SIGTERM 和 dispose 共用同一个关闭 Promise。服务进程在 15 秒内完成正常退出，超时由守护进程清除所属进程组，下次启动按中断恢复。

## 6. 数据存储与状态设计

### 6.1 文件与事实来源

| 位置 | 归属与生命周期 |
|---|---|
| `<agentDir>/auth.json` | 原 AuthStorage，键为提供商，API Key 项为 `{type:"api_key",key:string}`，保留已有 OAuth 项。沿用本地保存方式和锁。 |
| `<agentDir>/models.json` | 原 `providers` 及其他现有顶层字段。SessionBridge 负责读写与掩码，ModelRegistry 负责解析与模型可用性。 |
| `<agentDir>/settings.json`、`<cwd>/.pi/settings.json` | SettingsManager 管理全局值与项目覆盖。Web 保存全局允许项，回读有效值。项目覆盖导致实际值不同要提示。 |
| Windows 的 `%APPDATA%/pix/pix-settings.json`、Linux 的 `$XDG_CONFIG_HOME/pix/pix-settings.json` | 原 SettingsStore v4。未设置目录时 Windows 用用户目录下 AppData/Roaming，Linux 用 `~/.config`。保留其他键，沿用原迁移。 |
| `<agentDir>/web-sessions/<时间>_<sessionId>.jsonl` | SessionManager 唯一写者，WebHost 通过它写运行标记。会话列表和当前分支均可重建。ACP 如启用，继续使用现有 `<sessionFile>.acp.json` 辅助文件。 |
| `<agentDir>/web-files/<sessionId>/<fileId>/` | WebFiles 唯一应用写者。目录内为 `meta.json` 和 `data.<安全后缀>`，无后缀时用 data.bin。文件名、扩展名、ID 不得由下载请求覆盖。 |
| `<PIX_WORKDIR>` 及账户可访问的其他云机目录 | 正常工作文件。Agent 按用户要求使用本机工具处理。应用的缓存与临时文件清理绝不遍历或删除这些工作文件。 |

会话和文件目录放在静态资源目录之外。在 `web-sessions` 上使用现有 proper-lockfile 的实例锁。第二个进程不能同时打开相同目录写入。Linux 用 0700 目录、0600 私有文件和 0077 umask。Windows 用服务账户自己的受控目录。锁只保护 Web 宿主间的并发，不能约束同账户手动执行的命令。

### 6.2 持久化记录

保持 `CURRENT_SESSION_VERSION=3`。只追加以下 custom 条目，内部 data 使用版本 1。它们不进入模型上下文。正式 user、assistant、toolResult 原样由 SDK 写一次。

| 条目或文件 | 持久化字段 | 约定 |
|---|---|---|
| `pix.web.start` | `{v:1,runId,base,inputs:FileRef[]}` | 起始时间用条目 timestamp。后随的首条 user 的 displayText 存用户原话，inputs 顺序用于核对重复提交。标记单独存在不表示已接收。 |
| `pix.web.end` | `{v:1,runId,phase,failure?:WebError}` | phase 只取 completed、cancelled、failed、interrupted，timestamp 是结束时间。每个已接收任务至多一个结束标记。 |
| `message(toolResult)` | SDK 消息中的 `toolName="publish_file"`、`isError=false` 与 C06 的 details | 归属最近未结束的同分支 run。按 file.id 去重。来源必须是实际工具结果。 |
| `meta.json` | `{v:1,sessionId,file:FileRef,storedName:string,createdAt:string}` | storedName 只能是服务确定的单段数据文件名。保存前先写完数据，在同一文件系统完成临时目录改名后对外可见。 |

- 列表用 SDK 的 `includeAllMessagesText:false`，只在初次、会话变更和终态刷新。可在首次用户消息保存后用 `appendSessionInfo` 按 C01 写自动标题，用户改名优先。列表不返回 firstMessage 原值。正文和交付物从 `getBranch()` 重建。压缩只改变模型上下文，不移除早期可见回复或文件。
- 保存失败时废弃已不可信的内存写入视图。SDK 的 `_appendEntry` 先修改内存，`loadEntriesFromFile` 会跳过坏行。恢复前检查选中文件的头、完整行和末尾换行，发现损坏或更高版本就只报错并保留原文件。不得以截断、覆盖、自动迁移或清空目录修复。
- 无结束标记但有 user 的历史运行按 interrupted 投影。再次允许提交前补记一次 interrupted。若崩溃时有缺失 toolResult 的 assistant 工具调用，恢复模型上下文时剔除该未配对调用批次，保留历史展示和实际已登记文件，向下一轮说明须先核对现场。禁止伪造成功的工具结果。无 user 的孤立起始标记不参与 head 和收据查找。
- 当单个 Web JSONL 达到 16 MiB，允许当前任务正常结算，停止该会话的新提交，保留历史及下载，并提示新建对话。超过 32 MiB 的异常文件不整份载入，提示管理员离线处理。不要为了释放内存删除历史。可见历史按 C02 分页，只保留一个活动 SDK 会话，沿用其已有缓存预算。
- 上传完成但未发送的附件按临时资料处理，页面说明 24 小时有效。只清理超过 24 小时且确认未被会话引用的上传、副本和 .part。首次启动及每日空闲时执行，跳过使用中、记录不完整、所有权不明、历史损坏和链接项。已发送附件、已交付版本、会话及工作文件不自动到期。剩余空间不足 256 MiB 时停止接收新文件和交付复制，先保留会话写入空间。清理已引用资料由用户另行决定。

### 6.3 临时状态

WebHost 只在内存持有执行位、AbortController、当前问题 Promise、临时流式正文、运行计时、bootId 和 seq。连接和票据由传输实例持有。浏览器 Pinia 持有显示状态，普通文本草稿、已就绪文件 ID、未确认提交和普通问题草稿按会话写入当前标签的 sessionStorage。沿用最多 16 个草稿槽，排除 File 对象、Base64、授权选择、登录令牌和模型 Key。恢复时先匹配 sessionId 和问题 ID。服务重启前若空会话尚未建档，保留未发送的文字供用户主动取回，提示重新选择附件。旧 ID 不得悄悄绑定新会话。存储不可用时保留内存并告知刷新不能恢复。主动注销清除本标签的草稿和对话显示。

## 7. 与现有代码的兼容方案

| 领域 | 保持或变更 | 回归依据 |
|---|---|---|
| 模型和配置 | 保留原提供商格式、GUI v4、凭据来源顺序、自定义模型读取、掩码、候选合并和未保存离开提示。缺 Key 不自动 Mock。 | `fetch-models.test.ts`、`fetch-provider-models-bridge.test.ts`、`custom-providers-fetch.test.ts`、`provider-models.test.ts` 和 T1、T7 新增用例。 |
| SDK 和工具 | 保持本地文件、Bash、工具策略、主动压缩锁定、重试与自动压缩。保留 `SessionBridge` 的设置缓存和关闭时 flush。Web 默认不启动后台运行。 | `agent.test.ts`、`agent-loop.test.ts`、`agent-session-host-tool-policy.test.ts`、`acp-session-bridge.test.ts`、`engine-fingerprint-cache.test.ts`、`session-bridge-flush.test.ts`。 |
| 历史和迁移 | Web 使用独立目录。原 `sessions`、`pix-cli-sessions`、`uploads`、MCP 配置和旧项目数据原地保留。不会自动导入旧对话、激活旧目标或改写其头部。**无批量迁移脚本。** | 用带旧数据和空目录的两组样本启动。配置可读，旧历史字节不变。Web 的 v3 文件重启可见。 |
| 前端 | 复用现有布局样式、输入、澄清、Markdown 和设置能力。Web 用新快照模型替代原始事件拼接。旧装配器的独立测试仍执行。 | 原 `composer-store`、`streaming-resync`、`stop-feedback`、`markdown-cache`、`markdown-math` 及新增工作区用例。只通过旧测试不能说明新页面可用。 |
| 对外行为 | 保持 `/workspace`、`/settings`、`/api/health` 和 `/ws` 地址。WS 负载、health 返回、Web 登录、文件与命令接口有破坏性变更。前后端同批发布，不提供旧 IPC 兼容入口。 | 旧接口返回 404，静态深链接可刷新，未登录不能调用新接口。 |
| 安装和发布 | 保留 root 与 pix 双清单，模型目录源码继续参与编译。删除 Web 对 CLI、适配器及过期安装包测试的依赖。 | 从干净副本检查两处安装、SDK 编译、Web 构建和生产启动。允许第三方包声明可选 MCP peer，不能存在已解析的适配器或可调用的 MCP 功能。 |

历史 `packages/pix-cli` 中对已移除 API 的引用不属于本次验收。不要为满足文本搜索结果去修改 CLI、第三方代码、测试里的任意工具名或历史说明。原 `pix-lite-verify/open-workspace.mjs` 依赖固定 Chrome 路径和“打开工作目录”，`precheck.mjs` 没有验证真实对话，均不作为验收依据。

## 8. 任务包与主 Agent 执行协议

### 8.1 任务总览

硬依赖表示开始前必须验收的实际产物。契约依赖允许基于已冻结的声明和任务内替身开发，不能把替身测试当成集成通过。文件范围以 §3 同编号全部行组成，任务内的短路径按所在目录展开，不授权同目录的其他文件。

| 编号 | 验收目标 | 硬依赖 | 写入范围 | 契约依赖与可并行条件 | 最小通过证据 |
|---|---|---|---|---|---|
| T0 | 工作区和跨端契约可用 | 主 Agent 核验基线 | 共享声明、两处清单和锁、runtime、遗留 MCP 接点、检查入口 | 主 Agent 先定接口和依赖，独占依赖安装与 SDK 输出 | SDK 可解析、版本一致、Solo 无 MCP、旧 transport 夹具通过 |
| T1 | 可用的单会话桥和凭据写入 | T0 的 SDK、类型和依赖 | SessionBridge、Mock、探测、写作提示及两项测试 | C04、C06、C07。可注入测试工具，不等文件实现 | 实际循环可运行、审批可停止、凭据重启可读 |
| T2 | 上传到可下载版本 | T0 的 SDK 和类型 | chat-files、web-files、publish-file 及测试 | C01、C06。使用临时文件和 SDK 上下文替身 | 中文文件往返、超限和取消、文件版本独立 |
| T3 | 可靠的执行顺序和历史 | T0 的端口声明和 SDK | web-host、web-history 及两项测试 | C01–C07。可用替身会话与真实临时 SessionManager | 重发一次执行、重启不重做、切换不串话 |
| T4 | 受保护的 HTTP 和 WS | T0 的类型和 ws 依赖 | http-server、web-auth 及测试 | C01–C03、C05、C07、C09。使用独立回环端口和假 WebHost | 登录、同源、断网、下载、关闭成立 |
| T5 | 浏览器能恢复并安全提交 | T0 的公共类型与前端依赖 | 根组件、登录、路由、WebClient、会话与草稿 store 及两项测试 | C01–C03、C07–C08。可使用模拟传输 | 无重复请求、过时快照无效、草稿隔离 |
| T6 | 长辈可直接使用的写作页 | T0 的依赖与类型 | 工作区、写作组件、样式、Markdown 及两项测试 | C01、C08。T5 未完成时可先做独立组件，页面实挂等 T5 的 store | 实际挂载下完成输入、问答、停止、下载 |
| T7 | 网页设置可保存并生效 | T0 的依赖与类型 | 设置分发、设置存储、两页组件与对应测试 | C01、C04、C07–C08。T1、T5 可用替身，实际保存等两者验收 | 真实重读与界面保稿均通过 |
| T8 | 组装、回归和 Linux 交付 | T1–T7 已验收，T0 最终锁定 | index、Vite、端到端测试、部署示例、README | 主 Agent 独占正式入口、整体验收和发布目录 | 两平台验证、真实文件、断线与 2 GiB 预算有结果 |

T0 完成指共享类型、依赖产物和本包测试稳定。T1、T4、T5、T7、T8 将替换的旧引用可能仍在工作树中。此时不得宣称整站可编译。T0 首次交接应列明未切换的入口，其他任务只消费已验收的声明及 SDK。主 Agent 也可以先连续完成相互引用紧密的改动再交接。

### 8.2 可独立委派的任务包

**每份委派都要带齐四部分。**主 Agent 发送下方任务正文、§3 对应的确切路径行、本包列明的全部契约页原文和下方公共执行要求。跨任务接口的完整声明一并附上。任务正文已经写出本包应执行的关键行为。引用编号用于选取附件，不得只发编号或要求接收者自行寻找前文。若决定自己实现，同样使用该范围。

**公共执行要求**

- 工作基线为主 Agent 给出的实际提交及已验收改动。只改本包路径。先完整阅读将编辑的文件和实际调用方，在 node_modules 查明外部 API。使用顶层 import、明确类型和原有代码风格。不提交代码，不增依赖，不运行无关格式化。禁止用本包命令覆盖其他任务产物。
- 以下命令均为未来验收命令，未在设计阶段执行。未特别标注时从仓库根运行。`[pix]` 表示当前目录为 `pix`，不把标签当成命令。根有 tsx 4.22.1，pix 也有 tsx 4.22.1。新增后端测试用 node:test，渲染测试用现有 Vitest、happy-dom 和 Vue Test Utils。独立进程运行会改环境变量或全局 provider 的测试。
- 每包创建或修改的测试由该包执行。有依赖未装配时先跑可独立部分，记录缺项和负责人，装配后补跑才可关闭。使用独立临时 agentDir、cwd、GUI 配置目录、端口 0 和测试凭据。禁止触碰真实家用数据，禁止默认访问真实模型。只清理本次创建的临时资源。
- 每包回报均含五项。**改动文件**列准确路径和动作。**完成内容**列可观察行为。**验收结果**列工作目录、命令、退出状态、关键断言或实测值。**未解决问题**列失败、未执行项和影响。**契约疑问**列冲突证据、影响方和建议，无则写无。

#### T0　冻结类型、去掉 MCP、隔离 CLI

**产物与范围**　交付可供各包导入的共享类型、SDK 产物和可执行的 Web 检查入口。允许写 §3.1 全部路径。只由主 Agent 处理跨包依赖、锁文件与生成输出。不得修改 CLI 源码、模型目录源码、公共 Agent 循环或真实设置。不要在这里顺手修改 T1、T4、T5、T7 各自负责的 MCP 调用方。

**输入和契约**　附 C01–C09 完整声明及 §3.1。根工作区从 `packages/*` 改成五个明确路径，pix 独立安装。根 `build:pi` 使用依赖顺序 tui → ai 的 build:compile → agent → coding-agent，之后编译 pix-runtime。`version:pix -- --check` 只校验 pix、pix-runtime 与 file 引用。测试入口不得引用不存在的文件。保留 `createSoloSession`、`hostTools`、`SoloSession.close`，工厂参数改成只接收 `() => SessionManager`。内联压缩扩展与宿主 Mock 仍可工作，webPrompt 只影响 Web 创建路径。

**实施和验收**

- 在原有清单及两份锁上核对 C09 的固定版本。先分别运行 `npm install --package-lock-only --ignore-scripts` 与 `npm --prefix pix install --package-lock-only --ignore-scripts`。检查锁差异，使用 `npm install --ignore-scripts`、`npm --prefix pix install --ignore-scripts` 更新开发副本。干净环境才用 ci。既有 `pix/scripts/link-workspace-deps.mjs` 会移除不匹配的目标目录，只在受控的新安装目录确有链接错误时处理。
- `node scripts/version-pix.mjs --check`。对两份锁检查 `packages/mcp-adapter`、直接 SDK 和已安装节点，核实 `@google/genai` 可选 peer 文本与实际安装的区别。根 `npm ls --workspaces --depth=0`、`npm --prefix pix ls --depth=0` 不应列出 PiX CLI、适配器或直接 MCP SDK。
- 使用已验证的依赖产物。执行阶段已获准构建时运行现有 `npm run build:pix-runtime`，先确认其子命令已去掉适配器及 CLI。若没有可用产物且项目规则未授权构建，先交付类型和可独立验证部分，向主 Agent 报告哪些运行测试缺产物。
- 新增 `node --import tsx packages/pix-runtime/test/solo-web.test.ts`。在临时目录放一个不会访问外网的 MCP 配置样本，断言没有配置加载、连接、子进程和相关工具，重复关闭不报错。跑 `npm --prefix pix run test:renderer -- settings-rpc-errors stats-refresh-scheduling stop-feedback streaming-resync`，保留原错误、指标及停止行为。移除专属刷新测试的功能依据是 MCP 已退出，T4、T8 再从网络侧验收。
- 交接时附真实 SDK 输出位置、锁状态、C01–C09 声明和退出构建的包。禁止以 mock 模块填补缺失的 CLI 导出。

#### T1　用原有 SDK 提供一个真实云机会话

**产物与范围**　写 `pix/src/main/` 下的 `session-bridge.ts`、`mock-provider.ts`、`providers/fetch-models.ts`、`writing-prompt.ts` 和 `__tests__/web-session.test.ts`、`__tests__/web-credentials.test.ts`。只消费 T0 的 Solo 和 SDK。禁止修改 HTTP、共享类型、文件服务、前端或原 SDK 接口。

**输入和契约**　附 C01、C04、C06、C07。现有入口为 SessionBridge.start → _createSession → createSoloSession → _activateSession。给 SessionBridgeOptions 增加 web，内含 sessionsDir、office、publishTool。实现 currentSession、openWebSession、promptWeb 及已有输入和关闭方法。传入 PreparedInput 的 text 给模型，displayText 给用户，images 和 attachments 各传一次。成功预检时调用 beforeRun，不能提前承诺写盘。取消必须到达视觉预处理、等待输入和 `AgentSession.abort()`。关闭使用原 `flushIfHasUserMessages` 和 dispose。

网页固定使用当前 cwd 和专属 sessionsDir。按服务器列表由 ID 取回文件。保留本地绝对路径读写和 Bash、默认 approval 与其他执行模式。工具逐个执行，允许的集合见 C04。必须保留 `RequestUserInputRequest.purpose`，审批只能接受“允许执行”或“拒绝”。严禁把 Web 忙会话转入后台。清理所有 MCP 适配器字段、查询和关闭分支。模型及密钥管理保持现有文件与锁语义，AuthStorage 与 SettingsManager 写入均须读取错误队列。探测禁用命令型密钥，标记掩码的各层 Header 可无损写回。即使配置错误，用户仍能打开设置。

**验收**　新增并运行 `[pix] node --import tsx --test src/main/__tests__/web-session.test.ts src/main/__tests__/web-credentials.test.ts`。用真实临时文件夹和 faux 响应，验证缺密钥不进 Mock、目录外写入可批准和拒绝、执行普通命令、等待审批中止、扩展名单、双关闭、写盘失败不报成功、重启重读与模型覆盖头不泄露。

运行 `[pix] node --import tsx --test src/main/__tests__/acp-session-bridge.test.ts src/main/__tests__/engine-fingerprint-cache.test.ts src/main/__tests__/session-bridge-flush.test.ts src/main/__tests__/fetch-models.test.ts src/main/__tests__/fetch-provider-models-bridge.test.ts`。测试中传入同样的假基址，补充地址变更不复用密钥和错误信息不泄密用例。回报实际活动工具和取消后残留的进程数。

#### T2　让材料进入云机，让成品离开云机

**产物与范围**　写 `pix/src/main/chat-files.ts`、`pix/src/main/web-files.ts`、`pix/src/main/publish-file.ts`、`pix/src/main/__tests__/web-files.test.ts`。使用 T0 的文件端口与 SDK。禁止改 SessionBridge、会话格式、HTTP、工具全局策略和原始工作文件清理规则。

**输入和契约**　附 C01、C06、§6.2。复用 processChatFiles 中的签名识别和编码处理。实现 createWebFiles(root)，提供 receive、prepare、publish、open、close。FileRef 只含 id、name、kind、size、source。单次 4 文件、单项上传 16 MiB、合计 32 MiB、成品 32 MiB。真实字节流超限也拒绝。文本累计预览 32 KiB，原件保留。图片按 C06 有界处理。其他文件入模型清单，DOCX 和 PPTX 不尝试 UTF-8。准备步骤只接受本会话 ID 集合，按输入顺序工作。

唯一 SDK 工具 `publish_file({path})` 使用 ctx.cwd 和真实 sessionId，允许账户有权限的绝对路径，取消信号原样传入。完成独立副本后以 `details={kind:"pix.web.result",version:1,file}` 返回。是否进入历史由 SDK 保存，下载权限由 T3 校验。清理只接触服务自有临时记录。宿主调用 sweep 并传入引用查询。引用集合为 null 或查询失败时跳过，文件层不能自行解析会话。

**验收**　新增并运行 `[pix] node --import tsx --test src/main/__tests__/web-files.test.ts`。覆盖中文同名、零字节、无 Content-Length、流中越限、无效编码、伪图片、Office 原始字节、跨会话、路径分隔符、链接、源变动、读写取消、磁盘不足、过期未引用与已引用保护。交付完成后修改工作文件，之前下载仍逐字节相同。

#### T3　串行控制、恢复与可见历史

**产物与范围**　写 `pix/src/main/web-host.ts`、`pix/src/main/web-history.ts` 及对应的 `__tests__/web-host.test.ts`、`__tests__/web-history.test.ts`。消费 T0 冻结端口，可替代 T1、T2、T7 具体对象。禁止访问 Vue、socket、凭据值或直接写 JSONL。

**输入和契约**　附 C01–C07、§6。WebHost 是 Feed 加 state、sessions、history、command、settings、upload、download、close 的唯一实现。先核对 sessionId、requestId 的历史或在途请求，再检查 head 和并发。重复提交共享确认结果，冲突返回 ID_CONFLICT。准备时先占用，不能持锁等待整个 prompt。beforeRun 通过 `SessionManager.appendCustomEntry` 写 start，SDK 保存 user 后才允许返回 202。必须验证订阅时序，不能在 agent 监听器里自等。

运行态覆盖等待输入、退避、压缩和停止。已接收任务的结束由整个 prompt、最后一条 assistant、运行标志和磁盘结果共同决定。使用 MessageUpdateCoalescer 合并输出，按当前分支重建 RunView。发帧前先更新投影，按进程递增 seq。断开订阅不取消执行。下载只查询当前分支登记的 ID。向 WebFiles.sweep 提供所有分支和在途附件的引用集合，未知时返回 null。恢复时处理孤立标记和缺失工具结果。配置变更和切换经同一个准入检查。WebHost.close 取消并等待任务，收尾后释放桥。

**验收**　新增并运行 `[pix] node --import tsx --test src/main/__tests__/web-host.test.ts src/main/__tests__/web-history.test.ts`，再运行 `[pix] node --import tsx src/main/__tests__/message-update-coalescer.test.ts`。用可控 Promise 复现两标签同时发、丢确认、旧 base、准备中取消、长时间等待输入、答复与停止竞争、多个 agent_end、重试成功、压缩后历史、写盘失败和退出中断。相同 ID 只产生一条用户消息和一次执行，任何旧代次都不能改动新任务。

#### T4　保护所有浏览器入口

**产物与范围**　写 `pix/src/main/http-server.ts`、`pix/src/main/web-auth.ts`、`pix/src/main/__tests__/web-transport.test.ts`。依赖 T0 提供的 ws 类型和服务端口。不得改模型、业务状态、会话存储、正式启动文件或 Vite 配置。

**输入和契约**　附 C01、C02、C03、C05 的 WebHost 接口、C07、C09。现有 startHttpTransport 直接调用 ipcMain.invoke，把上传完整读入内存。新入口只接受 `{config,service}`，返回真实 port、host、url 和可重复 close。只开放 C02 列出的路径，JSON 成功和失败各一层。校验 method、Host、Origin、Cookie、字段及负载后再进入 WebHost。没有任意 IPC、服务器打开外链或递归删除功能。

登录凭证与 API Key 分开。POST 和 WS 均校验 Origin，下载、状态和设置共用票据，注销关闭相应连接。使用 ws 的 noServer 升级流程，在 handleUpgrade 前认证。ready 加当前 cursor，连接只接收后续帧。慢连接关闭后由浏览器重取快照。静态目录只允许实际构建文件、首页和两个应用路由。路径规范化后按目录边界和真实路径校验。未知 API、未命中的资源、链接越界均 404，不能把 index.html 当成响应。静态 HTML 不长期缓存，API、登录与下载设置 no-store、nosniff，禁止外站嵌入。

**验收**　新增并运行 `[pix] node --import tsx --test src/main/__tests__/web-transport.test.ts`。用真实回环端口 0 和假 WebHost 覆盖未登录访问、伪造或缺失 Origin、WS 认证失败、票据过期、登录限速、二进制上传、JSON 超限、已注销下载、旧接口 404、静态深链接、心跳及多次启停。验证拒绝的请求从未调用业务方法，错误内容不泄露 token、Key 和堆栈。

#### T5　统一浏览器状态与登录

**产物与范围**　写 `pix/src/renderer/` 下的 `main.ts`、`App.vue`、`router.ts`、`pages/HomePage.vue`、`utils/web-bridge.ts`、`stores/web-store.ts`、`stores/composer-store.ts`、`__tests__/web-client.test.ts`、`__tests__/web-store.test.ts`。依赖 T0。禁止改写作页、设置页、后端、共享协议和锁文件。

**输入和契约**　附 C01–C03、C07 的请求与返回、C08、§6.3。一个 App 订阅，一个应用级 webClient，一个 useWebStore。使用相对 URL 和 Cookie，不再安装 window.pixApi。首页处理访问口令和首次恢复。登录后不要求用户输入服务器目录。先接 WS ready，再取 WebState 和列表，按 bootId 与 seq 处理缺号及重连。最新连接和最新同步请求才可提交结果。保持 HTTP 重连期间的 stop 和 respond。显式注销才销毁本标签普通草稿。

按 sessionId 保存文字、FileRef 和待确认请求。未确认请求携带原 requestId、base、message 和有序 fileIds。失败、登录中断和过期事件不清空其他草稿。服务端已确认才能清除对应提交。路由卸载不发送停止、不代答。问题保留与当前 ID 匹配的答案，工具审批需用户本次点击。WebClient 解包错误，WebStore 决定如何提示和恢复。暴露 C08 的全部字段与动作供 T6、T7 使用。

**验收**　新增并运行 `npm --prefix pix run test:renderer -- web-client web-store composer-store streaming-resync stop-feedback`。模拟收到 ready 后快照返回前有多条更新、缺号、快速重连、旧连接晚到、刷新时丢收据、旧会话上传回调、401、重复停止、双标签答复冲突和提交期间用户另写文字。断言订阅及重连计时器至多各一个，含原始密钥的字段不进入 Web Storage。

#### T6　完成写作界面

**产物与范围**　写 `pix/index.html` 及 `pix/src/renderer/` 下的 `assets/styles/main.css`、`pages/WorkspacePage.vue`、`components/session/WritingTranscript.vue`、`components/input/WritingComposer.vue`、`components/session/AgentMessageView.vue`、`utils/markdown.ts`、`__tests__/agent-message-view.test.ts`、`__tests__/writing-room.test.ts`。独立组件只依赖 T0。实挂测试要求 T5 store 可用。不得另开 WS、直接 fetch、改设置或把旧工作台挂回路由。

**输入和契约**　附 C01、C08、§5.2–5.3。WorkspacePage 只使用 useWebStore 提供的 state、sessions、connection、draft、canSend、submitting、stopping、answers、questionIndex 和动作。历史与实时回复都按 RunView.id 显示一次。下载只调用 download(FileRef)。写作区复用现有 InputArea 的组合输入守卫和 ClarificationCard 的普通问题交互。审批仅有显式允许一次、拒绝两个动作，映射到 `answers.approval`。取消普通问题传 `{id,answers:{},cancelled:true}`。无终态时保留停止和输入区，不发送第二个任务。错误说明用户可以做什么。

新写作控件采用语义化 HTML 和已有 CSS 变量。保持原有 Vuetify 初始化和现成组件用法。新增或改变 Vuetify API 前，必须按仓库规则查阅 `vuetify_guide`。当前仓库根没有该目录，且 .gitignore 忽略它。没有指南时使用原生控件实现，不猜属性。外部 HTML 在 AgentMessageView 的 v-html 之前净化，保持未变内容不重新解析。代码复制不能依赖已经卸载的 SessionView 事件代理。

**验收**　新增 writing-room，修改 agent-message-view，运行 `npm --prefix pix run test:renderer -- writing-room agent-message-view markdown-cache markdown-math ui-ux-polish`。挂载测试涵盖中文选词、附件失败后继续、空文件提示、审批键值、问题间返回、下载真实版本和停止按钮。用真实浏览器补验 360 px 窄屏、桌面、200% 缩放、Tab 焦点、上滚阅读及长文件名。重新进入设置后返回，运行和问题仍存在。

#### T7　保持原有网页配模与密钥保存

**产物与范围**　写 `pix/src/main/ipc-handlers.ts`、`pix/src/main/settings-store.ts`、`pix/src/main/__tests__/web-settings.test.ts` 及 `pix/src/renderer/` 下的 `stores/settings-store.ts`、`stores/auth-store.ts`、`pages/SettingsPage.vue`、`components/settings/CustomProviders.vue`、`__tests__/acp-ui.test.ts`、`__tests__/custom-providers-fetch.test.ts`、`__tests__/web-settings.test.ts`。依赖 T0。T1 和 T5 的声明稳定即可分层实现。遇到桥内问题交给 T1，不能多人编辑 SessionBridge。

**输入和契约**　附 C01、C04、C07–C08、§6.1。后端 `createSettingsApi(bridge,store)` 只分发 SettingsCommand。内置 Key 走 setApiKey/removeAuth，自定义配置走 getCustomProviders/setCustomProviders。SENTINEL 保留，null 清除，字符串更新。保存模型设置后从注册表回读可用模型，未选模型也能进入设置。GUI v4 与 SDK 各写自己的字段，写入结果有错误就保留表单。模型、思考、执行模式和服务地址都要显示真实生效值。探测遵守原有接口类型与候选合并规则。保持设置页对自定义提供商的未保存提示、打开状态及编辑锁定。密钥不可回显，不保存在浏览器持久存储。

复用原 SettingsPage、CustomProviders、SettingsGroup、SettingsRow 的既有控件与布局。删除 MCP 分区和过时桌面交互，未在 Preferences 中的字段保留原磁盘值，不随表单保存。按项目要求先核实 Vuetify 指南，缺失时不引入未经核实的组件用法。旧 UI 测试若依赖原客户端，只调整与当前公开边界有关的注入，保持原有业务断言。

**验收**　新增并运行 `[pix] node --import tsx --test src/main/__tests__/web-settings.test.ts`。运行 `npm --prefix pix run test:renderer -- web-settings custom-providers-fetch provider-models settings-rpc-errors acp-ui`。验证无 Key 启动、添加后立即选用、重开服务后仍可用、移除后不再误报可用、自定义 Key 保留和清除、探测失败、过期候选、写盘失败、部分保存和离开确认。应使用测试目录与假提供商，不能对真实端点验证测试密钥。

#### T8　由主 Agent 组装并完成发布验收

**产物与范围**　写 `pix/src/main/index.ts`、`pix/vite.config.ts`、`pix/src/main/__tests__/web-e2e.test.ts`、`pix/test/web-office.test.ts`、`deploy/requirements-office.txt`、`deploy/pix-lite.service` 和 `README.md`。所有前置实现、锁与测试必须已验收。只由主 Agent 更改装配入口。其他问题回到对应写者。

**输入和契约**　附 C01–C09、§5–7。以 C09 的 startPixBackend 装配现有 SessionBridge、WebFiles、设置分发、WebHost、传输和一次性清理。Vite 只绑定 127.0.0.1，保持 5173 严格端口和 /api、/ws 同源代理，删除对仓库上两级目录的放行。静态资源默认从编译后入口相对定位。开发和生产使用相同的 API 及登录语义。禁止在前端注入服务访问令牌或模型 Key。

**跨模块验收命令**

| 目录 | 命令 | 用途和来源 |
|---|---|---|
| 根 | `git status --short --branch`、`git diff --check` | 检查实际文件边界、意外修改和空白错误。 |
| 根 | `node scripts/version-pix.mjs --check`、`npm run check` | T0 修正后的只读入口。检查实际脚本内容后才用，基线 check 含 --write 且引用缺失脚本。 |
| `packages/agent` | `npm exec --offline -- vitest run test/agent.test.ts test/agent-loop.test.ts` | 现有 Vitest。确认事件、串行工具和取消时序。 |
| `packages/ai` | `npm exec --offline -- vitest run test/faux-provider.test.ts test/api-error.test.ts` | 现有可控提供商和错误分类。 |
| `packages/coding-agent` | `npm exec --offline -- vitest run test/agent-session-host-tool-policy.test.ts test/tool-execution-policy.test.ts test/session-manager/save-entry.test.ts test/session-manager/build-context.test.ts test/auth-storage.test.ts` | 现有工具策略、保存和上下文回归。 |
| 根 | `npm run test:pix-runtime`、`npm --prefix pix run test:renderer` | 前者使用 T0 修正后的 Node 清单，后者跑现有 Vitest 全集。两者都不能代替真实网页验收。 |
| pix | `node --import tsx --test src/main/__tests__/web-e2e.test.ts` | T8 新增。随修正后的 runtime 集合已跑且结果有效时复用。 |
| pix | `node --import tsx --test test/web-office.test.ts` | T8 新增。使用真实 Bash、虚拟环境和文件，在 Linux 运行。缺环境明确报告阻塞。 |

不要把根目录旧 `npm test`、有写操作的旧 check 或失效的桌面用例作为通过依据。项目禁止未获要求的 `npm run build` 和 `npm test`。构建验收只在实施阶段获得相应授权后执行，包括间接调用这些命令的入口。缺授权或产物时继续已有产物能支持的验证，不得通过改名规避限制。

**干净安装和服务验收**

1. 在独立干净副本中分别使用 `npm ci --ignore-scripts`、`npm --prefix pix ci --ignore-scripts`。核实 `packages/ai/src/models.generated.ts` 与 `packages/ai/src/image-models.generated.ts` 均来自当前源码，未被构建重新生成。获准后使用 T0 修改的根 `npm run build`。检查 `pix/dist/main/main/index.js`、`pix/dist/renderer/index.html` 和 SDK 的 dist。构建和测试不触发 CLI 发布或安装生命周期。
2. Windows 安装可用 Git Bash，设置进程环境后从根执行 `npm --prefix pix run dev:web`。访问 `http://127.0.0.1:5173`，确认登录、Vite、HTTP、WS、热更新、含空格中文路径及停止。不能靠 Linux 专用环境赋值或手工再起第三个进程。Vite 的文件访问列表仅包含 pix 和解析实际链接必需的仓库内目录。
3. Linux 用同架构构建环境，保留根、五个工作区和 pix 的相对路径、清单、锁、编译产物、SDK 复制的主题与资源。生产副本使用 `npm ci --omit=dev --ignore-scripts` 和 `npm --prefix pix ci --omit=dev --ignore-scripts`。在目标平台安装，不复制 Windows node_modules。确认链接实际指向包含 dist 的工作区。独立虚拟环境激活后执行 `python -m pip install -r deploy/requirements-office.txt`，服务 PATH 应能找到该 python、Bash、rg 和 fd。
4. `PIX_SERVE_RENDERER=1` 由环境文件提供。在根用 `npm --prefix pix run start:web` 验证单进程托管。正式服务直接以 Node 执行相同入口，避免 npm 常驻。配置文件约定部署目录 `/opt/pix-lite/current`，私有环境文件 `/etc/pix-lite.env`，普通用户 `pix`，持久主目录 `/var/lib/pix-lite`。工作文件、凭据、会话和虚拟环境留在版本目录之外。
5. 服务样例配置 `Restart=on-failure`、`TimeoutStopSec=20s`、`KillMode=control-group`、`UMask=0077`、`MemoryHigh=896M`、`MemoryMax=1200M`，Node 初始使用 `--max-old-space-size=512`。核对主机实际支持的 cgroup。V8 堆预算不包括全部原生内存和 Bash 子进程。使用服务组监测总量，详见 [systemd 资源限制](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html) 和 [进程组清理](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html)。
6. 发布前停写并备份私有目录。回退时停止新服务，恢复上一套匹配的前后端产物和依赖，保留最新资料。旧版本不能读新数据时单独恢复备份副本，不覆盖现有数据。此任务只交付配置样例和操作说明，不代用户修改公网、系统服务或真实数据。

**端到端行为断言**

- `web-e2e.test.ts` 从编程入口在端口 0 启动真实后端。使用独立的假提供商执行至少一次工具往返，不能只检查 Mock 回显。走登录、上传、发送、追问、回答、写文件、publish_file、下载、切换、重启。断开 WS 再连时能从快照恢复。两次相同提交只有一次文件副作用。关闭后在同一进程再启动，不复用旧监听、凭据和用户输入。
- `web-office.test.ts` 使用测试内构造的 DOCX 和有两页、中文标题与图片的 PPTX。让 faux 的工具响应经真实 SDK 调用本机 Bash 读写，再执行 publish_file，通过受保护的 HTTP 下载。独立重新打开文档，核正文、段落、目标标题、页序、非目标内容、图片和原件。损坏输入或缺库应得到清楚的失败，不能摆出不存在的下载卡。
- 在授权的实际模型和合成材料上，人工完成一次从空配置保存 Key 到生成、追改、下载的过程。确认模型知道文件在哪里、能选合适工具、知道何时交付。真实模型费用与材料外发需已有授权。没有凭据可完成全部离线测试，但不声称真实模型体验已验证。
- 从登录到完成验证未登录 WS、设置和下载不可用。检查旧 channel、MCP 标签、自动连接、CLI 构建依赖和浏览器请求中的服务密钥。检查日志时只记录状态，不保存或公开秘密值。

**2 GiB 主机负载**

用 Linux 的服务组和本机浏览器分开测量。预热一次对话，空闲 60 秒记录 `/proc/<Node PID>/status` 的 VmRSS。用 `systemctl show pix-lite.service -p MainPID -p ControlGroup -p MemoryCurrent -p MemoryPeak -p NRestarts` 获取服务数据。不可用的属性改读对应 cgroup 的 memory.current、memory.peak、memory.events。没有 peak 时以每秒采样最大值标注“采样峰值”，不能冒充内核峰值。

在同一实例执行 20 轮中文问答、5 次会话切换、一份接近上限的普通附件、一次图片处理、Word 生成、PPT 修改、一次运行中停止和两标签各 5 次重连。任务依次运行，另测并发提交只接受一次。记录每阶段峰值、终态、关闭后连接数和进程数。重复相同负载一次判断是否持续增长。按 §1.2 判定。若超预算，先按测量定位是 SDK 冷启动、历史加载、图片、工具输出、连接还是外部程序。定位后按 §8.3 修改预算来源所在的模块，不先提高限制。

### 8.3 主 Agent 执行协议

1. **核验基线。** 从实际工作目录读取 AGENTS.md、当前 HEAD、`git status --short --branch`、未暂存及已暂存差异。将 §3 与现存路径、导出、脚本对照。记录其他会话的工作并避开。发现相同文件已有他人改动时先明确合并责任。
2. **冻结契约。** 主 Agent 负责 C01–C09 的当前文本和 T0 共享声明。先确定命令字段、投影、阶段、配置语义、文件归属、错误、工具名单和验收值，再交付可消费的声明。依赖项未冻结时可并行读代码，不允许各任务自行定义兼容版本。
3. **选择实际执行顺序。** 依据 §8.1 的硬依赖、接口稳定度、可用工具和写入范围动态决定。串行、主 Agent 自行完成或委派普通子 Agent 都可以。不得要求专用 workflow、单独工作树、常驻后台任务或多级派生。
4. **交付完整输入。** 每次发出任务带当前任务正文、准确路径、完整适用契约、已验收的前置产物、运行目录、命令、禁止修改项和五项回报格式。说明阅读依据的代码版本。执行者只向主 Agent 回报，遇到共享问题提交证据，不等待其他执行者。
5. **保护共享工作树。** 同一文件同一时期只有一位写者。主 Agent 独占锁文件、依赖安装、生成输出、版本入口和最终装配。对同一 dist、Vitest 缓存、固定端口、私有配置、全局模型注册或格式化会产生冲突的操作串行执行。任何人不得用清理或还原整个工作树解决冲突。
6. **逐包验收。** 主 Agent 查实际 diff、未跟踪文件和执行记录。检查类型、调用者、异常及取消路径。替身验证通过只证明该包行为。未执行、失败、阻塞和通过分别记录。禁止用半成品、口头结论或已失效的测试结果替代验收。
7. **处理变更。** 执行者说明实际路径和符号、失败或冲突证据、影响的契约与调用方、建议修改和新增验收。主 Agent 核验后更新本方案的有效任务范围、接口、依赖和验收要求，把完整变化发给所有受影响的执行者。只暂停依赖该问题的工作。已确认的技术错误必须修正，不继续沿用错误计划。
8. **完成集成。** 逐项检查登录到交付、保存到重启、停止到再发、断线到恢复。执行 T8 的适用检查，确认生产入口、浏览器网络请求与实际安装依赖都符合设计。对仍受环境阻塞的项目说明影响和缺少的证据。未经要求不提交、不推送、不部署。
9. **最终交接。** 报告实际改动、启动方式、回归结果、内存读数、权限边界和剩余限制。需要交给用户判断的决策列明具体风险与被阻塞的任务。已解决的实现细节不留作待选方案。

## 9. 执行约束与决策权限

### 9.1 由主 Agent 维护的架构约束

- 网页单入口、同源 HTTP 与 WS、单进程单执行位，复用 SessionBridge、Solo、AgentSession、Agent 和现有模型注册表。不得引入另一套 Agent 循环、全局后台会话池或浏览器直连模型的第二条路径。
- Agent 按云机账户权限操作本机。网页下载只识别已登记的副本。改变系统账户权限、对外开放监听、弱化审批或放宽凭据回读都要先取得明确授权。
- 模型 Key 沿用云机本地文件和原有网页设置。新登录口令与模型凭据独立。继续使用 SessionManager v3 和既有 ACP 机制。浏览器不能直接写历史、执行远程 IPC 或决定实际磁盘路径。
- 产品没有 CLI 兼容责任。MCP 移除以 §3 列明的范围为限。保留现有源码模型表，不改为在线生成。任务范围、依赖版本和公共签名变动统一按 §8.3 裁决。
- 遵守仓库的完整阅读、顶层导入、依赖固定、安装禁用生命周期脚本和指定测试规则。未获授权不删除额外有意保留的功能。若后续用户指令与仓库要求冲突，覆盖前按 AGENTS.md 取得明确确认。

### 9.2 执行者可以自主决定

在不改变公开结果和写入边界的前提下，执行者可决定私有变量、函数拆分、局部数据结构、错误文案、测试替身、CSS 排版和单元测试组织。对内部缓存、分段读取和响应合并的局部优化须能说明解决的实际问题。不可顺带升级框架、引入计划外依赖、批量格式化其他模块或通过删除断言消除失败。

### 9.3 假设与需要人类决定的边界

| 事项 | 本版采用的条件及理由 | 影响 |
|---|---|---|
| 使用者与标签页 | 单一可信使用者，共享活动对话和设置，适合家庭自用。 | 两个标签能看到相同任务，不能各自同时运行。要向其他独立用户开放须重新确定隔离与认证要求。 |
| 历史和材料 | 未提出导入或销毁旧资料，使用独立 Web 目录，保留已发送材料及结果。 | 原历史不自动出现在网页。导入、覆盖或自动删除已持久化资料须获得明确授权，只阻塞相应数据操作。 |
| 工作目录与文档环境 | 默认工作目录、文档虚拟环境和各项配额是可调整的部署参数或首版工程默认值。Web 仍能按账户权限访问目录外文件。 | 上线前用目标账户核实磁盘、路径与程序。调整实现限额需同步 UI 提示、契约和测试。 |
| 真实模型与材料外发 | 不预设提供商、地址、付费账户或哪些家庭资料能对外发送。 | 未配置且未授权真实模型时，只阻塞 T8 的付费试用和实际资料处理。离线集成用合成样本完成。 |
| 外网访问 | 本阶段不确定域名、TLS 终止点和信任的代理。 | 只阻塞公网发布。确认前保留回环监听，不开放云机管理能力。 |

当前设计、工程分工与离线开发无需再选择架构。实施前按当前仓库权限处理实际删除和构建授权，生产部署及不可逆数据操作不由本方案自动授权。
