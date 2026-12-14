# PiX Lite 网页

这一分支只交付单用户网页写作助手。浏览器与 API 同源。服务只监听 `127.0.0.1`。登录口令和模型密钥分开存放。

## 要求

- Node.js 22.19 或以上
- 可选：独立虚拟环境中的 Python，用于 Word 和 PowerPoint。依赖见 `deploy/requirements-office.txt`

## 配置

| 变量 | 作用 |
|---|---|
| `PIX_WEB_TOKEN` | 32 字节随机数的无填充 base64url。没有合法值时服务不会启动 |
| `PIX_HOST` / `PIX_PORT` | 默认 `127.0.0.1` 和 `8787` |
| `PIX_ORIGIN` | 浏览器来源。开发默认 `http://127.0.0.1:5173`，托管页面时默认 `http://127.0.0.1:8787` |
| `PIX_WORKDIR` | 工作目录。缺省时创建用户主目录下的 `PiX` |
| `PI_CODING_AGENT_DIR` | 模型、密钥和会话目录，默认 `~/.pi/agent` |
| `PIX_SERVE_RENDERER` | `1` 时由同一进程托管已构建的页面 |
| `PIX_MOCK` | `1` 时使用与正式数据分开的本地演示模型 |

会话在 `<agentDir>/web-sessions`。上传和交付副本在 `<agentDir>/web-files`。模型密钥在 `<agentDir>/auth.json` 和 `models.json`。界面偏好在 Windows 的 `%APPDATA%/pix/pix-settings.json`，Linux 的 `$XDG_CONFIG_HOME/pix/pix-settings.json`。

令牌放在本机环境或 `/etc/pix-lite.env`，不要写进前端，也不要提交到仓库。

## 启动

在仓库根目录安装依赖并编译 SDK：

```bash
npm install --ignore-scripts
npm --prefix pix install --ignore-scripts
npm run build:pix-runtime
```

开发时前后端一起启动，页面在 `http://127.0.0.1:5173`：

```bash
npm --prefix pix run dev:web
```

生产由一个 Node 进程托管页面和 API：

```bash
npm --prefix pix run build
PIX_SERVE_RENDERER=1 npm --prefix pix run start:web
```

Linux 服务样例是 `deploy/pix-lite.service`。部署目录 `/opt/pix-lite/current`，运行用户 `pix`，数据目录 `/var/lib/pix-lite`。工作文件、密钥、会话和虚拟环境放在版本目录之外。

## 使用与恢复

登录后进入最近的对话。没有模型时可以先写草稿，到设置里保存密钥并选择模型，不必重启。刷新页面或短暂断网不会取消正在进行的任务。停止后才能再发下一条。

下载只提供 Agent 用 `publish_file` 交付的副本。回复里的路径和链接不能当下载。

进程退出后，只恢复已经写入会话文件的内容。未结束的任务显示为中断，不会自动重做。会话文件损坏时保留原文件，不截断、不覆盖。

发布前先停止服务并备份 `<agentDir>` 和界面配置目录。回退时换上匹配的前后端产物，保留现有资料。旧版本读不了新数据时，只恢复备份副本。

## 验收

离线验收使用假模型，不调用付费接口：

```bash
node --import tsx --test src/main/__tests__/web-e2e.test.ts
```

在装有 Bash、python-docx 和 python-pptx 的环境中再跑：

```bash
node --import tsx --test test/web-office.test.ts
```

没有文档库时，这项会说明环境不足，不会生成不存在的下载。
