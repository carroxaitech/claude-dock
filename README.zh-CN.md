<div align="center">

# Claude Dock

把本机（**Windows PC**）或云端（**Linux VPS**）运行的 **Claude Code** 会话安全延伸到**手机浏览器（PWA）**、**飞书**和**Telegram**。可作为独立工具使用，也可作为核心组件接入自定义产品外壳（参考配套成品 [yy-claude](https://github.com/carroxaitech/yy-claude)）。

[![Release](https://img.shields.io/github/v/release/carroxaitech/claude-dock?style=flat-square)](https://github.com/carroxaitech/claude-dock/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux-lightgrey?style=flat-square)](#快速使用客户端)

[English](./README.md) | **简体中文**

</div>

---

> 如需多内核支持（**Claude Code + Antigravity CLI + Muse Code**），请访问 [Agent Remote Dock](https://github.com/carroxaitech/agent-remote-dock)。

## 核心特性

- **端到端加密**：手机浏览器与本机之间全程 AES-256-GCM 加密，自托管 Hub 仅转发密文，密钥只保留在配对链接片段中。
- **双端并行**：电脑终端与手机端同时可见可操作，权限确认、提问卡片与计划审批谁先答谁生效，另一端即时同步。
- **双向文件与主动发文件**：手机网页支持 50 MiB 分片收发、多文件 ZIP 打包、在线 Markdown/代码/图片预览；会话内置 `send_file` MCP 工具，在聊天中直接让 Claude 找文件并按提问来源回发。
- **飞书 / Telegram 通道与原生命令交互**：本机长连接/长轮询直连，不经中转 Hub；电脑或网页工作期间自动静默，`/list` 切换会话自动拉取最近 2 轮问答，支持 `/close` 直接关闭会话，Telegram 静音落盘最终回复并自动注册原生命令菜单。发送任意 Claude Code `/` 命令（如 `/model`、`/usage`、`/resume` 等）弹出终端界面时自动转为 2×4 按键卡片原地操控，或发 `/screen` 随时查看终端。
- **核心与产品分离**：通过一份 `product.json` 即可封装成独立产品，核心引擎与产品配置分仓库独立热更新，更新后当前启动窗口原地刷新进入新版且绝不覆盖本地配置；接入自托管 Hub 时自动经 Hub 鉴权中转拉取更新，未配 Hub 时自动识别 Windows 系统代理，并支持在 Release 清单中标记重要更新（`--required` / `--min-version`）自动升级。

## 多端同步效果

同一个 Claude Code 会话，在电脑终端、手机浏览器、Telegram 与飞书四端实时同步，任意一端作答即刻生效：

<p align="center">
  <strong>电脑终端（CLI）</strong><br /><br />
  <img src="docs/screenshots/cli.png" alt="电脑终端（CLI）" width="640" />
</p>

<table align="center">
  <tr>
    <th align="center">手机浏览器（PWA）</th>
    <th align="center">Telegram</th>
    <th align="center">飞书</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/mobile-web.jpg" alt="手机浏览器（PWA）" width="250" /></td>
    <td align="center"><img src="docs/screenshots/telegram.jpg" alt="Telegram" width="250" /></td>
    <td align="center"><img src="docs/screenshots/feishu.jpg" alt="飞书" width="250" /></td>
  </tr>
</table>

## 架构

```text
手机浏览器 (PWA) ── E2EE WebSocket ──► Hub (自托管 Linux 节点) ──► 本机 Daemon ──► Claude Code (ConPTY)
飞书 / Telegram   ──────── 本机直连（长连接 / 长轮询）──────────► 本机 Daemon
```

仓库目录：

- `packages/shared`：通信协议与端到端加解密
- `packages/hub`：轻量自托管中转服务（托管 Web 静态资源、WebSocket 转发与鉴权白名单更新中转）
- `packages/agent`：Windows / Linux 跨平台守护进程、伪终端会话宿主（ConPTY / POSIX PTY）、文件服务、聊天通道与双轨自更新
- `packages/web`：手机端 PWA（React + Vite）
- `deploy/`：systemd 与 Nginx 部署模板
- `tools/`：打包、验包与产品发布工具

## 快速使用（客户端）

### Windows PC（x64）

从 [Releases](https://github.com/carroxaitech/claude-dock/releases/latest) 免登录下载：

- `claudedock-v*-win-x64.zip`：标准版（需本机已装 Windows Terminal 或 PowerShell）
- `claudedock-v*-win-x64-wt.zip`：自带 Windows Terminal Preview 便携版

1. 解压后，双击 `start.bat` 自动生成 `config.json`（不覆盖已有配置）。
2. 在菜单按 `h` 填入自托管 Hub 地址与设备令牌（详见 [docs/CONFIG.md](docs/CONFIG.md)），按 `a` 添加工作目录，按 `q` 扫码配对手机浏览器；按 `m` 绑定飞书/Telegram，按 `u` 检查并更新。

### Linux VPS（x64，无 PC 24/7 全天候运行）

在已安装 Linux 版 Claude Code 的 VPS 上执行一行安装：

```bash
curl -fsSL https://raw.githubusercontent.com/carroxaitech/claude-dock/main/install-linux.sh | bash
```

> 安装脚本会自动把 `claudedock` 注册为全局命令（`/usr/local/bin/claudedock`）：
> - 以 `root` 执行时，会自动创建/复用非 root 用户 `claudedock`（可通过 `CLAUDEDOCK_USER` 覆盖），并安装自动降权包装脚本——此后以 `root` 直接执行 `claudedock ...` 也会自动以非 root 身份运行，彻底规避 Linux 版 Claude Code 禁止 `root` 使用 `--dangerously-skip-permissions` 的限制。
> - 以普通用户执行时，会安装到 `~/.local/bin/claudedock` 并自动配置全局软链或 `PATH`。

1. 直接运行 `claudedock`（或 `claudedock menu`）进入交互菜单；也可直接通过下方非交互独立命令完成全部配置（适合 `ssh-mcp` 与自动化脚本）。
2. 开启 `systemd` 常驻守护（菜单按 `s` 或 `claudedock autostart on`）后即可关闭 SSH，全天候通过手机浏览器 / 飞书 / Telegram 操作。
3. 会话载体默认 `auto`：**已装 `tmux` 时自动在 `tmux` 后台运行**（需要人工介入时 SSH 执行 `tmux attach -t cd-<短ID>` 即可双端并行），未装 `tmux` 时自动退回 `headless` 纯后台运行。
4. 后续升级执行 `claudedock update` 或在菜单按 `u` 即可原子替换二进制并自动重启新版守护进程。

## 命令行参考（支持非交互 / 自动化调用）

所有配置与运维功能均提供独立的非交互子命令，方便通过 SSH、脚本或 `ssh-mcp` 直接调用（所有命令均不会在标准输出回显敏感令牌/密钥）：

| 场景 | 命令示例 | 说明 |
| --- | --- | --- |
| 交互主菜单 | `claudedock` 或 `claudedock menu` | 交互终端无参运行自动进入菜单 |
| 常用工作目录 | `claudedock workdir list [--json]`<br>`claudedock workdir add /path/to/dir [--create]`<br>`claudedock workdir remove <path\|序号>` | 增删查工作目录（`--create` 自动创建不存在的目录） |
| 远程 Hub 与设备 | `claudedock hub status [--json]`<br>`claudedock hub set --url wss://your-hub/agent --token <DEVICE_TOKEN> --name MyVPS`<br>`claudedock hub set --launcher tmux --allow-any-dir false`<br>`claudedock hub set --mirror https://ghfast.top/`（清空用 `--clear-mirror`） | 配置 Hub 地址、设备令牌、设备名、会话载体、更新镜像，守护进程 3 秒内自动热加载 |
| 飞书 / Telegram 通道 | `claudedock channel status [--json]`<br>`claudedock channel set-feishu --app-id cli_xxx --app-secret <SECRET>`<br>`claudedock channel set-telegram --token <BOT_TOKEN> [--proxy http://127.0.0.1:7890]`<br>`claudedock channel bind-code [--json]`<br>`claudedock channel disable <feishu\|telegram>`<br>`claudedock channel unbind <feishu\|telegram>` | 配置应用后会自动生成一次性绑定码（`/bind <码>`）；多台设备请各自使用独立机器人 |
| 手机配对链接 | `claudedock pair`<br>`claudedock pair --qr`<br>`claudedock pair --rotate` | 输出 E2EE 配对链接、终端打印二维码或轮换密钥使旧链接失效 |
| 会话管理 | `claudedock open --cwd /path/to/dir [--continue]`<br>`claudedock sessions [--json]` | 打开/继续指定目录会话；列出活动会话（Linux 同时显示 `tmux: cd-<短ID>`） |
| 守护进程与自启 | `claudedock daemon` / `daemon stop` / `daemon restart`<br>`claudedock autostart on\|off\|status` | 管理后台常驻进程与 Windows Startup / Linux systemd 开机自启 |
| 自更新与诊断 | `claudedock update [--check] [--core] [--product] [--all] [--mirror <url>]`<br>`claudedock doctor`<br>`claudedock selftest` | 检查或执行自更新；全面诊断 Hub / Claude / 通道状态；离线自检 |

## 自托管 Hub 部署

服务端部署见 [docs/DEPLOY_HUB.md](docs/DEPLOY_HUB.md)。

## 基于核心开发自定义产品

想把 Claude Dock 作为底层核心，封装成自带模型配置、启动菜单和独立更新通道的产品（如 `yy-claude`），见 [docs/PRODUCT_GUIDE.md](docs/PRODUCT_GUIDE.md)。

## 本地开发与构建

环境要求：Windows 10/11、Bun 1.4+。

```powershell
bun install
bun run verify
bun run build:web
```

构建公开 Release 资产：

```powershell
bun tools/package/build-github-release.ts --repo carroxaitech/claude-dock
# 重要安全/修复版本可附加 --required 或 --min-version 1.3.10，客户端启动时免确认自动升级
```

## License

[MIT](LICENSE)
