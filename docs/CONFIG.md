# 配置说明

程序运行时读取 `config.json`（产品模式下位于 `data/config.json`）。仓库与发布包中只提供 `config.json.example`，首次运行会自动复制生成实际配置文件；后续自更新不会覆盖已存在的 `config.json`。

## 完整示例

```json
{
  "hubUrl": "wss://dock.example.com/agent",
  "deviceToken": "replace-with-your-hub-device-token",
  "deviceName": "My-PC",
  "workDirs": [
    "D:\\Projects\\demo"
  ],
  "linkedDirs": [
    "D:\\Docs"
  ],
  "allowAnyDir": false,
  "launcher": "auto",
  "e2e": true,
  "updateMirror": ""
}
```

## 字段说明

| 字段 | 说明 |
|---|---|
| `hubUrl` | 自托管 Hub 的 Agent WebSocket 地址（`wss://<你的域名>/agent`） |
| `deviceToken` | 与 Hub 服务端 `DEVICE_TOKEN` 一致的接入令牌；留空时仅本地运行，不连接 Hub |
| `deviceName` | 手机端显示的设备名，留空自动取本机主机名 |
| `workDirs` | 允许从手机新建会话的常用工作目录列表（产品模式下改由 `launcher.config.ini` 管理） |
| `linkedDirs` | 外部关联目录，手机端「文件」可直接浏览与拉取，可在启动菜单按 `l` 增删 |
| `allowAnyDir` | 是否放开浏览本机任意目录（默认 `false`，敏感密钥路径始终硬拦截） |
| `launcher` | 终端拉起方式：`auto` / `wt` / `pwsh` / `powershell` |
| `e2e` | 是否启用浏览器与本机端到端加密（默认 `true`） |
| `updateMirror` | 可选 GitHub 下载镜像前缀（如 `https://mirror.example.com/`）；留空时，已配置有效 Hub 会自动优先经 Hub `/updates/` 鉴权中转拉取，否则直连 GitHub 并自动识别 Windows 系统代理 |

## 聊天通道（可选）

飞书与 Telegram 凭据由启动菜单按 `m` 交互录入并写入本地 `config.json` 的 `channels` 字段，无需手改 JSON。
