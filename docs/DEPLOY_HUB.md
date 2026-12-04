# Hub 服务端部署（Linux x64）

Hub 负责托管手机端 PWA 静态页面并转发端到端加密的 WebSocket 帧，不保存对话明文，单机占用极低。

## 1. 下载发布包

从 [Releases](https://github.com/carroxaitech/claude-dock/releases/latest) 下载 `claudedock-hub-v*-linux-x64.zip`，解压到 `/opt/claude-dock`：

```bash
mkdir -p /opt/claude-dock
unzip claudedock-hub-v*-linux-x64.zip -d /opt/claude-dock
chmod +x /opt/claude-dock/claudedock-hub
```

## 2. 配置环境变量

参考 `deploy/hub.env.example` 创建 `/opt/claude-dock/hub.env`：

```dotenv
HOST=127.0.0.1
PORT=3091
DATA_DIR=/opt/claude-dock/data
WEB_ROOT=/opt/claude-dock/web
DEVICE_TOKEN=替换为至少24位随机字符串
```

生成随机令牌示例：`openssl rand -hex 24`。

## 3. 注册 systemd 服务

```bash
cp /opt/claude-dock/deploy/claude-dock-hub.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now claude-dock-hub
curl -fsS http://127.0.0.1:3091/healthz
```

## 4. 配置 Nginx 反向代理（HTTPS + WebSocket）

参考 `deploy/nginx-claude-dock.conf`，将 `server_name` 与证书路径替换为你的域名和 SSL 证书，重载 Nginx 后访问 `https://dock.example.com/healthz` 返回 `200` 即部署完成。

## 5. 更新前端或 Hub

- 仅更新前端：直接替换 `/opt/claude-dock/web/` 目录，无需重启 Hub 进程。
- 更新 Hub 二进制：替换 `/opt/claude-dock/claudedock-hub` 后执行 `systemctl restart claude-dock-hub`。
