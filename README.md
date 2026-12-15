# PiX Lite

单用户通用 Agent 工作区。Vue 网页通过同源 HTTP 和 WebSocket 连接 Rust 后端。服务动作与 Agent 循环分别开发和测试，在 `pix-backend` 进程内共享一个 Tokio 运行时。Linux 部署只需后端二进制文件、前端静态文件和实际使用的工具环境。

## 快速启动

需要 Rust 1.91 或更高版本的稳定工具链、系统链接器和 Node.js 22.19 或更高版本。以下命令都从仓库根目录执行。Windows 建议安装 Git for Windows，以便 Agent 使用 Bash。

```sh
npm --prefix frontend ci --ignore-scripts
npm run dev:frontend
```

另开一个 PowerShell 终端启动后端。以下命令生成临时口令，并在终端显示一次供浏览器登录。不要将口令或模型密钥写入 Vite 环境变量。

```powershell
$env:PIX_WEB_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('base64url')"
$env:PIX_WEB_TOKEN
npm run dev:backend
```

打开 [本机网页](http://127.0.0.1:5173)，输入口令。模型未配置时进入设置，保存 API Key 或自定义提供商。要离线试用，在启动后端前设置 `$env:PIX_MOCK = "1"`。它只启用本地回显模型，使用独立配置和历史。

后端也可直接执行 `cargo run --manifest-path backend/Cargo.toml --bin pix-backend --locked`，无需 Node.js、前端依赖或旧 SDK。前端单独复制后可在其目录内运行 `npm ci --ignore-scripts`、`npm run check`、`npm run test:renderer`、`npm run dev`。Vite 将 `/api` 和 `/ws` 代理到后端。

## 构建与验证

默认命令使用根目录 `package.json`、`frontend/`、`contracts/`、`backend/Cargo.toml`、`backend/Cargo.lock` 和 `backend/crates/`。只需安装上面的前端依赖。根目录和 `backend/` 无需安装 npm 依赖。

```sh
npm run check:web
npm test
npm run build
```

- `check:web` 检查协议、前后端依赖方向、Rust 各目标及 Vue 类型。`npm test` 运行协议、Rust 工作区和独立网页测试。
- `npm run build` 依次构建 Rust 和 Vue。也可分别运行 `npm run build:backend` 与 `npm run build:frontend`。输出是 `backend/target/release/pix-backend`（Windows 加 `.exe`）和 `frontend/dist/`。设置了 `CARGO_TARGET_DIR` 时以其指向的目录为准。
- `cargo test --manifest-path backend/Cargo.toml --workspace --locked` 可独立执行后端测试。端到端测试启动实际二进制和回环模拟模型，使用临时目录。原生文档测试无需 Python。若已安装 [Python 文档库](deploy/requirements-office.txt)，还会运行旧脚本的对照测试。

## 文档操作

Word、PowerPoint、Excel 和 PDF 的基础操作内置在 Rust 后端。启动时无需探测 Python，网页的 Office 状态表示基础工具可用。打开文档时，Agent 依据附件扩展名加载对应的[内置指南](backend/crates/office/skills/)。没有附件时，模型可用 `load_skill` 选择格式。指南仅加入当前轮的系统提示，文档正文按数据处理。

| 格式 | 支持的操作 | 边界 |
| --- | --- | --- |
| DOCX | 创建段落和标题、按段落读取、精确替换、设置字体 | 编辑已有文件时定位正文段落，保留未改动的部件 |
| PPTX | 创建标题页和正文页、按页读取、修改文本和字体 | 按演示顺序和文本框编号定位，不能完整设计任意动画和图形 |
| XLSX | 新建多工作表、按行读取、修改单元格、追加行 | 显式公式对象才写入公式。编辑后清除可能过期的结果缓存 |
| PDF | 按页提取文字、选页、合并及重排 | 不含 OCR，不直接修改 PDF 正文。加密文件和带表单、签名的拆合任务不支持 |

使用 `office_read` 找到目标，调用 `office_create` 或 `office_edit` 生成新文件。`office_validate` 检查文件结构，视觉排版仍需单独确认。通过 `publish_file` 发布下载副本。只读模式仅开放读取和校验。审批模式写出工作目录需用户同意。原生工具不覆盖已有文件，遇到不支持的格式会说明原因。原有 Bash 工具仍可使用，另行准备 Python 环境后也能执行自定义脚本。

单个文档工具调用输入合计和输出各不超过 32 MiB，浏览器上传仍为每个文件 16 MiB。Office 压缩包最多 2,000 个成员，展开合计最多 64 MiB，拒绝带宏、签名、异常路径和过于复杂的文档。

### 可选的 LibreOffice

需要把 DOCX、PPTX、XLSX 导出为 PDF，或需要在服务器上重新计算工作簿时，安装对应的 LibreOffice 组件和文档使用的字体。`office_render` 按需启动无界面进程，使用独立的临时配置，转换完成后退出。将 XLSX 另存为 XLSX 可请求重算，导出后应核对公式缓存和关键结果。不同排版引擎、字体和公式兼容性可能影响输出，保留原件。含外部关系的文档不送入转换器。

默认查找 PATH 中的 `soffice` 或 `libreoffice`，Windows 也检查常用安装目录。可以用 `PIX_SOFFICE` 指定可执行文件的绝对路径，设为 `off` 可关闭转换。将 `PIX_TEST_LIBREOFFICE=1` 加入测试环境可要求转换测试实际执行。

## 目录与接口

| 目录 | 职责 |
| --- | --- |
| [frontend](frontend/) | Vue、Vite、Pinia 独立工程。[web-bridge.ts](frontend/src/renderer/utils/web-bridge.ts) 负责网络通信。 |
| [contracts](contracts/) | [Web v1 协议与维护说明](contracts/README.md)。构建内核不需要前端，编译服务层需要保留相对位置的 `contracts/openapi.json`。 |
| [agent-api](backend/crates/agent-api/) | 内核、存储与服务共享的进程内接口。 |
| [agent-core](backend/crates/agent-core/) | 单 Agent 循环、会话、工具调用、重试、上下文压缩和恢复。 |
| [providers](backend/crates/providers/) | OpenAI Chat Completions、Responses、Anthropic Messages、Gemini 及其兼容服务。更新内置模型时维护 [models.json](backend/crates/providers/src/models.json)，随二进制编译。 |
| [tools](backend/crates/tools/) | 文件、命令、交互、执行模式与工具审批。 |
| [office](backend/crates/office/) | 文档内存读写、OOXML 定点编辑、格式及压缩包校验。文件权限和外部转换由工具层负责。 |
| [storage](backend/crates/storage/) | 服务端配置、会话日志、附件及下载副本。 |
| [service](backend/crates/service/) | 命令校验、设置、单任务准入、收据、停止、超时和浏览器事件排序。 |
| [server](backend/crates/server/) | 进程装配、登录、HTTP、WebSocket、可选静态站点和退出清理。 |

## 配置与数据

| 配置 | 含义 |
| --- | --- |
| `PIX_WEB_TOKEN` | 必填。32 个随机字节的无填充 base64url 字符串，和模型凭据分开保存。 |
| `PIX_HOST`、`PIX_PORT` | 仅监听 `127.0.0.1`，默认端口 8787。 |
| `PIX_ORIGIN` | 浏览器访问的源，含协议和非默认端口，无尾斜杠。默认开发源为 `http://127.0.0.1:5173`。非回环入口需 HTTPS。 |
| `PIX_API_PROXY` | Vite 的代理目标，默认 `http://127.0.0.1:8787`。 |
| `PIX_RENDERER_DIR` | 可选。含 `index.html` 的前端发布目录绝对路径。指定后默认源改为后端本地地址。 |
| `PIX_WORKDIR` | 已存在的工作目录绝对路径。未指定时在用户主目录创建 `PiX`。Agent 使用服务账户的文件与命令权限。 |
| `PI_CODING_AGENT_DIR` | Agent 数据目录，默认 `~/.pi/agent`。`PIX_MOCK=1` 时使用其 `web-mock/` 子目录。 |

模型密钥、提供商、运行偏好沿用 Agent 目录中的 `auth.json`、`models.json`、`settings.json`。界面偏好沿用 Windows 的 `%APPDATA%/pix/pix-settings.json` 或 Linux 的 `$XDG_CONFIG_HOME/pix/pix-settings.json`（默认 `~/.config/pix/pix-settings.json`）。

支持本地 API Key 和环境变量。网页只回读密钥状态或掩码。Rust 不执行 `!cmd` 动态凭据命令，原有配置保留。使用动态凭据的模型需先更换凭据来源。未移植的专用协议不会出现在可用模型列表中。

Rust 首次启动使用空会话，随后将会话与文件写入 Agent 目录下的 `rust/web-sessions/` 和 `rust/web-files/`。旧版 `web-sessions/` 与 `web-files/` 原样保留。浏览器断开不会停止任务。重启后未结束任务标为中断，不自动重做。下载只认当前会话已引用的上传原件和 `publish_file` 交付副本。

## Linux 部署与回退

1. 在目标 Linux 架构的构建机上编译发布版。把 `pix-backend` 安装至 `/opt/pix-lite/current/backend/pix-backend`，前端产物内容放至 `/opt/pix-lite/web/current`。运行时无需仓库、Rust 工具链或 npm。
2. 用有独立主目录的 `pix` 账户运行 [systemd 服务](deploy/pix-lite.service)。将 `PIX_WEB_TOKEN`、`PIX_ORIGIN` 等放进受限读取的 `/etc/pix-lite.env`。配置和用户资料放在发布目录外。使用可选的 LibreOffice 时确保服务账户能执行转换程序。
3. 使用 [Caddy 回环样例](deploy/Caddyfile.example) 时设 `PIX_ORIGIN=http://127.0.0.1:8080`。同源转发 `/api/*` 和 `/ws`，保留 Host、Origin 与 WebSocket 升级。样例只监听本机。
4. 切换前停止现有后端并备份配置。保持单一写者。回退时先停止 Rust，再启动旧版，保留 Rust 新资料供后续使用。

## 旧版对照

[原 SDD](PiX-Lite-Web-SDD.md)、`backend/src/`、`packages/`、`pix/` 和 `packages/ai/src/models.generated.ts` 保留作旧版参考。仅需运行旧版时，另行安装旧依赖并执行下列命令。

```sh
npm ci --ignore-scripts
npm --prefix backend ci --ignore-scripts
npm run build:legacy-backend
npm --prefix backend run test:core
npm --prefix backend run test:service
npm --prefix backend run start:legacy
```

旧界面回归入口为 `npm run test:legacy-renderer`。默认检查、构建、运行和部署均不调用旧版后端。
