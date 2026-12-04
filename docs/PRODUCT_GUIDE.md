# 基于 Claude Dock 核心构建自定义产品

Claude Dock 支持「核心程序 + 产品配置」分离。当可执行文件上一级目录存在 `product.json` 时，自动进入产品模式（运行数据隔离到 `<产品目录>/data/`），无需修改核心源码。

典型示例见 [yy-claude](https://github.com/carroxaitech/yy-claude)。

## 产品目录结构

```text
my-product/
├── product.json                 # 产品声明（名称、窗口标题、模型档案、更新源）
├── start.bat                    # 调用 core\<exeName> launch
├── core/                        # 来自 claude-dock Release 的核心引擎（不入产品 Git 库）
│   ├── <exeName>                # 由 claudedock.exe 重命名而来
│   ├── conpty.dll
│   ├── OpenConsole.exe
│   └── CORE_VERSION.txt
├── profiles/
│   └── default.cfg.example      # API 配置模板（首次运行自动复制为 .cfg）
├── templates/
│   └── claudecode.tpl.json      # Claude Code settings 模板（支持 {{URL}} {{KEY}} {{MODEL}}）
└── data/
    └── config.json.example      # 远程 Hub 配置模板（首次运行自动复制为 config.json）
```

## `product.json` 示例

```json
{
  "schema": 1,
  "id": "my-agent",
  "name": "My Claude Launcher",
  "version": "1.0.0",
  "exeName": "my-agent.exe",
  "windowTitle": "my-claude",
  "hubUrl": "wss://dock.example.com/agent",
  "profile": {
    "dir": "profiles",
    "template": "templates/claudecode.tpl.json",
    "defaultModel": "claude-sonnet",
    "clearProxyEnv": true,
    "keyLabel": "API Key"
  },
  "workDirs": {
    "ini": "launcher.config.ini",
    "defaultEntryLabel": "Agent 默认（不指定路径）"
  },
  "update": {
    "coreRepo": "carroxaitech/claude-dock",
    "productRepo": "your-org/my-product",
    "coreVersionRange": "^1.3.0"
  },
  "launcher": {
    "closeAfterOpen": true
  }
}
```

## 双轨独立自更新

配置了 `update` 后，使用者在启动菜单按 `u` 或执行 `<exeName> update` 即可分别更新：

- **更新核心引擎**（`--core`）：从 `coreRepo` 的 `releases/latest/download/latest.json` 拉取 `claudedock-core-*-win-x64.zip`，校验 SHA-256 后热替换 `core/`。
- **更新产品配置**（`--product`）：从 `productRepo` 的 `latest.json` 拉取轻量配置包 `*-config-*.zip`，校验 SHA-256 后更新模板、`product.json` 与文档。

以下用户文件在更新时强制跳过，永不覆盖：`profiles/*.cfg`、`data/config.json`、`data/state/`、`launcher.config.ini`、`core/terminal/`。

## 打包与发布

在 `claude-dock` 源码目录下执行：

```powershell
bun tools/product/release-github.ts <你的产品目录> --repo your-org/my-product --prefix my-product
```

将输出目录中的压缩包与 `latest.json` 上传到 GitHub Release 即可。
