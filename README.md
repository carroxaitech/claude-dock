<div align="center">

# Claude Dock

Securely extend local (**Windows PC**) or cloud (**Linux VPS**) **Claude Code** sessions to **Mobile Web (PWA)**, **Feishu (Lark)**, and **Telegram** — works standalone or as an embeddable core for custom products (see [yy-claude](https://github.com/carroxaitech/yy-claude)).

[![Release](https://img.shields.io/github/v/release/carroxaitech/claude-dock?style=flat-square)](https://github.com/carroxaitech/claude-dock/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux-lightgrey?style=flat-square)](#quick-start)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

> Looking for multi-kernel support (**Claude Code + Antigravity CLI + Muse Code**)? Check out [Agent Remote Dock](https://github.com/carroxaitech/agent-remote-dock).

## Features

- **End-to-End Encryption (E2EE)**: Full AES-256-GCM encryption between mobile browsers and your host. The self-hosted Hub only relays ciphertext; the encryption key stays inside the pairing URL fragment.
- **Dual-End Real-Time Sync**: Desktop terminal and mobile clients stay visible and interactive at the same time. Permission confirmations, question cards, and plan approvals follow first-responder-wins with instant sync across all clients.
- **Bidirectional File Transfer & Proactive `send_file`**: Mobile Web supports 50 MiB chunked transfers, multi-file ZIP export, and inline Markdown/code/image previews. The built-in `send_file` MCP tool lets Claude locate and send local files back to whichever channel you asked from.
- **Native Feishu (Lark) & Telegram Channels**: Direct connection from your host (long-connection / long-polling, no Hub required). Automatic noise reduction while working on desktop/web, last-2-Q&A history sync on `/list` session switch, `/close` to end sessions directly, silent final-reply logging & native command menu on Telegram, and automatic 2×4 keypad cards for any interactive Claude Code `/` command (such as `/model`, `/usage`, `/resume`) or `/screen`.
- **Core / Product Separation**: Wrap into a standalone product with a single `product.json`. Core engine and product config update independently without overwriting local settings, with in-place window reload, authenticated Hub update relay, automatic Windows proxy detection, and optional mandatory updates (`--required` / `--min-version`).

## Multi-Client Sync Preview

One Claude Code session synced in real time across Desktop CLI, Mobile PWA, Telegram, and Feishu — respond from any client and all others update instantly:

<p align="center">
  <strong>Desktop Terminal (CLI)</strong><br /><br />
  <img src="docs/screenshots/cli.png" alt="Desktop Terminal (CLI)" width="640" />
</p>

<table align="center">
  <tr>
    <th align="center">Mobile Browser (PWA)</th>
    <th align="center">Telegram</th>
    <th align="center">Feishu (Lark)</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/mobile-web.jpg" alt="Mobile Browser (PWA)" width="250" /></td>
    <td align="center"><img src="docs/screenshots/telegram.jpg" alt="Telegram" width="250" /></td>
    <td align="center"><img src="docs/screenshots/feishu.jpg" alt="Feishu (Lark)" width="250" /></td>
  </tr>
</table>

## Architecture

```text
Mobile Browser (PWA) ── E2EE WebSocket ──► Hub (Self-Hosted Linux) ──► Host Daemon ──► Claude Code (PTY)
Feishu / Telegram    ────── Direct (WS / Long-Polling) ─────────────► Host Daemon
```

Repository layout:

- `packages/shared`: Protocol schema and E2EE crypto
- `packages/hub`: Lightweight self-hosted relay (PWA static hosting, WebSocket relay, and allowlist update proxy)
- `packages/agent`: Windows / Linux daemon, PTY session host (ConPTY / POSIX PTY), file service, IM channels, and dual-track updater
- `packages/web`: Mobile PWA (React + Vite)
- `deploy/`: `systemd` and Nginx deployment templates
- `tools/`: Packaging, verification, and product release scripts

## Quick Start

### Windows PC (x64)

Download from [Releases](https://github.com/carroxaitech/claude-dock/releases/latest) (no GitHub login required):

- `claudedock-v*-win-x64.zip`: Standard package (requires Windows Terminal or PowerShell)
- `claudedock-v*-win-x64-wt.zip`: Portable bundle with Windows Terminal Preview

1. Extract and double-click `start.bat` to auto-create `config.json` (existing configs are never overwritten).
2. In the menu: press `h` to configure Hub URL & device token (see [docs/CONFIG.md](docs/CONFIG.md)), `a` to add workspaces, `q` to pair mobile browser via QR code, `m` to bind Feishu/Telegram, `u` to check for updates.

### Linux VPS (x64, 24/7 Headless / tmux)

Run the one-line installer on a Linux x64 VPS with Claude Code installed:

```bash
curl -fsSL https://raw.githubusercontent.com/carroxaitech/claude-dock/main/install-linux.sh | bash
```

> The installer registers `/usr/local/bin/claudedock` globally:
> - When run as `root`, it creates/reuses a non-root user `claudedock` (override with `CLAUDEDOCK_USER`) and installs a privilege-dropping wrapper, avoiding Linux Claude Code's restriction against running `--dangerously-skip-permissions` as `root`.
> - When run as a non-root user, it installs to `~/.local/bin/claudedock` and configures symlinks or `PATH`.

1. Run `claudedock` (or `claudedock menu`) for the interactive menu, or use the non-interactive CLI subcommands below.
2. Enable `systemd` autostart (press `s` in menu or run `claudedock autostart on`) to keep it running 24/7 after closing SSH.
3. Session launcher defaults to `auto`: uses **`tmux`** when installed (attach anytime via `tmux attach -t cd-<shortId>`), otherwise falls back to `headless`.
4. Upgrade anytime with `claudedock update` (or `u` in menu) for atomic binary swap and automatic daemon restart.

## CLI Reference (Non-Interactive / Automation Ready)

All config and ops actions provide standalone subcommands suitable for SSH, scripts, or `ssh-mcp` (tokens/secrets are never printed to stdout):

| Category | Command Examples | Description |
| --- | --- | --- |
| Interactive Menu | `claudedock` or `claudedock menu` | Opens the interactive terminal menu |
| Workspaces | `claudedock workdir list [--json]`<br>`claudedock workdir add /path/to/dir [--create]`<br>`claudedock workdir remove <path\|index>` | Manage favorite working directories (`--create` creates missing dirs) |
| Hub & Device | `claudedock hub status [--json]`<br>`claudedock hub set --url wss://your-hub/agent --token <DEVICE_TOKEN> --name MyVPS`<br>`claudedock hub set --launcher tmux --allow-any-dir false`<br>`claudedock hub set --mirror https://ghfast.top/` (`--clear-mirror` to clear) | Configure Hub URL, device token, device name, launcher, and update mirror; daemon hot-reloads within 3s |
| Feishu / Telegram | `claudedock channel status [--json]`<br>`claudedock channel set-feishu --app-id cli_xxx --app-secret <SECRET>`<br>`claudedock channel set-telegram --token <BOT_TOKEN> [--proxy http://127.0.0.1:7890]`<br>`claudedock channel bind-code [--json]`<br>`claudedock channel disable <feishu\|telegram>`<br>`claudedock channel unbind <feishu\|telegram>` | Save credentials and generate a one-time bind code (`/bind <code>`); use separate bots per host |
| Mobile Pairing | `claudedock pair`<br>`claudedock pair --qr`<br>`claudedock pair --rotate` | Print E2EE pairing link, render QR code, or rotate keys to invalidate old links |
| Session Control | `claudedock open --cwd /path/to/dir [--continue]`<br>`claudedock sessions [--json]` | Open/resume a session in a directory; list active sessions (includes `tmux: cd-<shortId>` on Linux) |
| Daemon & Autostart | `claudedock daemon` / `daemon stop` / `daemon restart`<br>`claudedock autostart on\|off\|status` | Manage background daemon and Windows Startup / Linux `systemd` autostart |
| Updates & Diagnostics | `claudedock update [--check] [--core] [--product] [--all] [--mirror <url>]`<br>`claudedock doctor`<br>`claudedock selftest` | Check/apply self-updates; diagnose Hub/Claude/channels; offline self-test |

## Self-Hosted Hub Deployment

See [docs/DEPLOY_HUB.md](docs/DEPLOY_HUB.md) for server deployment instructions.

## Building Custom Products

To package Claude Dock as the core engine of your own launcher product with custom model configs and independent updates (like `yy-claude`), see [docs/PRODUCT_GUIDE.md](docs/PRODUCT_GUIDE.md).

## Development & Build

Requirements: Windows 10/11, Bun 1.4+.

```powershell
bun install
bun run verify
bun run build:web
```

Build public Release assets:

```powershell
bun tools/package/build-github-release.ts --repo carroxaitech/claude-dock
# Add --required or --min-version 1.3.10 for mandatory auto-upgrades on launch
```

## License

[MIT](LICENSE)
