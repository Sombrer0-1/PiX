# PiX Lite

单用户通用 Agent 工作区。Vue 页面和 Node.js 服务分别安装、测试、构建与发布。浏览器只通过同源 HTTP 和 WebSocket 访问服务。后端保留 TypeScript 与现有 Pi 单 Agent 循环。

## 目录与职责

| 目录 | 职责 |
|---|---|
| [frontend](frontend/) | 独立的 Vue、Vite、Pinia 工程。浏览器的网络入口是 [web-bridge.ts](frontend/src/renderer/utils/web-bridge.ts)。 |
| [contracts](contracts/) | HTTP 与 WebSocket 的 v1 契约、TypeScript 同步工具和边界测试。 |
| [backend/src/service](backend/src/service/) | 服务动作。处理会话命令、配置、执行准入、收据、防重、超时、停止、问题和浏览器事件序号。 |
| [backend/src/agent](backend/src/agent/) | [AgentCore 接口](backend/src/agent/port.ts)和 Pi 实现。管理执行事件、工具调用结果、模型状态、历史回放和恢复。 |
| [backend/src/main](backend/src/main/) | 进程装配、HTTP、WebSocket、登录、文件存储、配置适配和现有 SessionBridge。 |
| [packages](packages/) | 后端使用的 Pi SDK 和 PiX Runtime 工作区。 |
| [pix](pix/) | 只供旧界面回归使用的组件和测试。无需在这里安装依赖或启动服务。 |

原 [SDD](PiX-Lite-Web-SDD.md) 描述解耦前的开发基线。当前目录、命令、配置与接口以本文和 [contracts](contracts/README.md) 为准。

## 单独开发前端

需要 Node.js 22.19 或以上。以下命令均从仓库根目录执行。在单独复制的 `frontend/` 中执行时，去掉 `--prefix frontend` 即可。

```sh
npm --prefix frontend ci --ignore-scripts
npm --prefix frontend run check
npm --prefix frontend run test:renderer
npm --prefix frontend run dev
```

Vite 监听 `http://127.0.0.1:5173`。它把 `/api` 和 `/ws` 代理到 `http://127.0.0.1:8787`，可用 `PIX_API_PROXY` 调整目标。安装、类型检查和单元测试不需要后端，联调需要运行中的 API。禁止把任何服务令牌或模型密钥写进 Vite 环境变量。

## 单独开发后端

根工作区安装 SDK，`backend/` 安装服务依赖。两者在同一仓库内使用相对路径链接。初次使用和 SDK 修改后需要编译工作区。

```sh
npm ci --ignore-scripts
npm --prefix backend ci --ignore-scripts
npm run build:pix-runtime
```

使用本机环境变量设置访问口令。下面的 PowerShell 命令只为当前终端生成临时口令。登录时使用该变量的值，长期运行时请在服务环境中单独配置。

```powershell
$env:PIX_WEB_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('base64url')"
npm --prefix backend run dev
```

开发时在不同终端启动前端和后端。单独运行后端时不需要前端目录。配置后可设 `PIX_MOCK=1` 进行本地演示，演示模式只使用本地回显模型。普通模式缺少密钥时仍可打开设置。

| 配置 | 含义 |
|---|---|
| `PIX_WEB_TOKEN` | 32 个随机字节的无填充 base64url 字符串。登录口令与模型凭据分开保存。 |
| `PIX_HOST`、`PIX_PORT` | 仅监听 `127.0.0.1`，默认端口 8787。 |
| `PIX_ORIGIN` | 浏览器实际访问的源，含协议和非默认端口，无末尾斜杠。默认开发源为 `http://127.0.0.1:5173`。 |
| `PIX_RENDERER_DIR` | 可选的静态发布目录绝对路径，目录内须有 `index.html`。默认只提供 API。指定目录时缺省源改为后端本地地址。原 `PIX_SERVE_RENDERER=1` 部署请改用本变量或独立静态站点。 |
| `PIX_WORKDIR` | Agent 工作目录，默认在用户主目录创建 `PiX`。服务账户的文件和命令权限仍然有效。 |
| `PI_CODING_AGENT_DIR` | 默认 `~/.pi/agent`。演示配置和会话位于其 `web-mock/` 子目录。 |

## 契约与回归

```sh
npm run check:web
npm --prefix backend run test:core
npm --prefix backend run test:service
npm run test:renderer
```

`check:web` 检查双端协议、依赖方向和前后端类型。`test:core` 不启动 HTTP。`test:service` 使用临时目录、模拟模型和短期回环端口验证登录、会话、文件、重连与重启。`test:renderer` 同时运行独立网页测试和旧界面回归，后者需要已编译的 SDK。全仓库运行时回归入口为 `npm run test:pix-runtime`，包含历史 Plan 测试。

文档能力使用服务账户 PATH 中的 Bash 和 Python。安装 [Office 依赖](deploy/requirements-office.txt) 后，在 `backend/` 运行 `node --import tsx --test test/web-office.test.ts`。没有对应库时仅验证不可用状态。

## 发布与恢复

- 在构建机运行 `npm --prefix frontend run build`，单独发布 `frontend/dist/` 内容。静态服务器只把网页路由回退到 `index.html`。同源转发 `/api/*` 和 `/ws` 时保留 Host、Origin 与 WebSocket 升级。
- 在构建机从根目录运行 `npm run build:backend`。部署根目录、工作区和 `backend/` 的清单、锁文件、编译产物与 SDK 资源，保持相对路径。Linux 上在根目录和 `backend/` 分别运行 `npm ci --omit=dev --ignore-scripts`。从根目录运行 `npm --prefix backend start`。无需发布前端源码或前端依赖。
- [systemd 样例](deploy/pix-lite.service) 使用 `/opt/pix-lite/current/backend` 和 `/etc/pix-lite.env`。[Caddy 回环样例](deploy/Caddyfile.example) 从 `/opt/pix-lite/web/current` 读取独立前端产物。使用样例时设置 `PIX_ORIGIN=http://127.0.0.1:8080`。公网域名和证书未配置。
- 模型密钥、提供商、运行偏好仍保存在 Agent 目录的 `auth.json`、`models.json`、`settings.json`。会话与文件沿用 `web-sessions/`、`web-files/`。界面偏好沿用 Windows 的 `%APPDATA%/pix/pix-settings.json` 或 Linux 的 `$XDG_CONFIG_HOME/pix/pix-settings.json`。
- 配置、资料与虚拟环境放在发布目录外。替换后端前停写并备份，回退时保留新资料，禁止新旧进程同时写同一目录。浏览器断开不会取消任务。服务重启后，未结束任务标为中断，不自动重做。下载只认已登记的上传原件和 `publish_file` 交付副本。
