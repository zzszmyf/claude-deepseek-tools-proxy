# claude-deepseek-tools-proxy

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-green.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)]()

零依赖（仅需 Node.js >= 20）的 Claude Code 扩展工具集，让你在不破坏现有主对话 `ANTHROPIC_BASE_URL` / API Key（如官方、网关或第三方中转）的前提下，使用独立的 **DeepSeek API Key** 接入 DeepSeek Tools API：

- **网页搜索**：`POST https://api.deepseek.com/v1/tools/search`
- **网页抓取**：`POST https://api.deepseek.com/v1/tools/fetch`（返回标题与干净的 Markdown 正文）
- **文档/图片 OCR**：`POST https://api.deepseek.com/v1/tools/ocr`（支持 PDF / Word / PowerPoint / 图片）

提供 **4 种接入模式**（按需选择）：

| 模式 | 是否改动主对话 URL/Key | 需常驻进程 | 支持 Search / Fetch / OCR | 推荐度 |
| --- | --- | --- | --- | --- |
| **1. Skill + CLI (`ds-tool`)** | ❌ 完全不改 | ❌ 不需要 | ✅ 全支持 | ⭐⭐⭐ 首选，最轻、省 Token、可跨 Agent/终端直用 |
| **2. MCP Server (`src/mcp.mjs`)** | ❌ 完全不改 | ❌ 按需拉起 | ✅ 全支持 | ⭐⭐⭐ 原生工具协议 |
| **3. `PreToolUse` Hook** | ❌ 完全不改 | ❌ 不需要 | Search + Fetch | ⭐⭐ 保留内置工具名 |
| **4. 轻量本地反代 (`src/server.mjs`)** | 串联上游（透传原 Key） | ✅ 需要 | ✅ 全支持 | 适合不支持 MCP/Skill 的客户端 |

---

## 快速开始（推荐：Skill + CLI）

### 1. 克隆并安装

```bash
git clone https://github.com/zzszmyf/claude-deepseek-tools-proxy.git
cd claude-deepseek-tools-proxy
./install.sh
```

`install.sh` 会自动完成：
1. 从 `.env.example` 生成 `.env`（如尚未存在）
2. 通过 `npm link` 全局安装 `ds-tool` 命令
3. 将 `skills/deepseek-tools` 软链安装到 `~/.claude/skills/deepseek-tools`（以及 `~/.agents/skills/deepseek-tools`）

### 2. 填写 DeepSeek API Key

编辑项目根目录下的 `.env`（已被 `.gitignore` 忽略，不会被提交）：

```env
DEEPSEEK_API_KEY=sk-your-deepseek-api-key
```

验证 CLI 是否正常工作：

```bash
ds-tool search "DeepSeek API documentation" --count 3
ds-tool fetch "https://api-docs.deepseek.com/zh-cn/" --max-chars 30000
ds-tool ocr /path/to/document.pdf --purpose text_recognition
```

### 3. 配置 Claude Code 权限（零侵入）

在 `~/.claude/settings.json` 中合并以下 `permissions`（**保留你原有的 `env` / `apiKeyHelper` / `hooks` 不动**）：

```json
{
  "permissions": {
    "deny": ["WebSearch", "WebFetch"],
    "allow": ["Bash(ds-tool *)"]
  }
}
```

重开 Claude Code 会话后，需要搜索、抓网页或 OCR 时就会自动触发 `deepseek-tools` Skill 并免确认执行。

---

## 其他接入方式

### 方式 2：零依赖 MCP Server

```bash
claude mcp add -s user deepseek-tools -- node /path/to/claude-deepseek-tools-proxy/src/mcp.mjs
```

在 `~/.claude/settings.json` 中合并：

```json
{
  "permissions": {
    "deny": ["WebSearch", "WebFetch"],
    "allow": ["mcp__deepseek-tools__*"]
  }
}
```

暴露 3 个 MCP 工具：`deepseek_search`、`deepseek_fetch`、`deepseek_ocr`。

### 方式 3：`PreToolUse` Hook（拦截内置 `WebFetch` / `WebSearch`）

在 `~/.claude/settings.json` 中追加 `hooks`（保留原有 `env` 不动）：

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "WebFetch|WebSearch",
        "hooks": [
          {
            "type": "command",
            "command": "HOOK_DIRECT=1 HOOK_INTERCEPT_WEBSEARCH=1 node /path/to/claude-deepseek-tools-proxy/hooks/webfetch-hook.mjs"
          }
        ]
      }
    ]
  }
}
```

### 方式 4：轻量本地反代（透明拦截 `/v1/messages` + 本地工具 HTTP 接口）

1. 在 `.env` 中配置主对话上游地址 `UPSTREAM_BASE_URL`（默认 `https://api.anthropic.com`；`UPSTREAM_API_KEY` 留空则自动透传客户端原 Key）。
2. 启动反代：
   ```bash
   npm start
   ```
3. 将客户端 `ANTHROPIC_BASE_URL` 指向 `http://127.0.0.1:8787`。
   - 普通 `/v1/messages` 请求原样流式透传上游。
   - 携带 `web_search_*` 服务端工具的请求自动拦截并路由至 DeepSeek `/v1/tools/search`，按 Anthropic JSON / SSE 格式返回。
   - 混合工具请求自动拦截 `web_search` / `web_fetch` 循环调用。
   - 同时提供本地 HTTP 接口（自动注入 `DEEPSEEK_API_KEY`）：

```bash
# 健康检查
curl -s http://127.0.0.1:8787/health

# 网页搜索
curl -s http://127.0.0.1:8787/tools/search \
  -H "Content-Type: application/json" \
  -d '{"query":"DeepSeek API documentation","count":3,"need_content":false}'

# 网页抓取
curl -s http://127.0.0.1:8787/tools/fetch \
  -H "Content-Type: application/json" \
  -d '{"url":"https://api-docs.deepseek.com/zh-cn/"}'

# OCR（原生 multipart/form-data 透传）
curl -s http://127.0.0.1:8787/tools/ocr \
  -F "purpose=text_recognition" \
  -F "file=@/path/to/document.pdf"

# OCR（本地路径 JSON 快捷调用）
curl -s http://127.0.0.1:8787/tools/ocr \
  -H "Content-Type: application/json" \
  -d '{"file_path":"/path/to/document.pdf","purpose":"text_recognition"}'
```

---

## 目录结构

```text
claude-deepseek-tools-proxy/
├── bin/
│   └── ds-tool.mjs             # 独立 CLI（search / fetch / ocr）
├── skills/
│   └── deepseek-tools/
│       └── SKILL.md            # Claude Code / Agent Skill 定义
├── src/
│   ├── config.mjs              # 零依赖 .env 配置加载
│   ├── deepseek.mjs            # DeepSeek /v1/tools/{search,fetch,ocr} 客户端
│   ├── anthropic.mjs           # Anthropic Messages 协议转换与 SSE 流合成
│   ├── server.mjs              # 轻量本地反代服务
│   └── mcp.mjs                 # 零依赖 stdio MCP Server
├── hooks/
│   └── webfetch-hook.mjs       # Claude Code PreToolUse Hook
├── test/
│   ├── proxy.test.mjs          # 单元测试（Mock 上游与 DeepSeek）
│   └── smoke-live.mjs          # 真实 API 冒烟测试
├── install.sh                  # 一键安装脚本
├── .env.example                # 环境变量模板
└── LICENSE                     # MIT License
```

## 测试

```bash
# 运行离线单元测试
npm test

# 运行真实 DeepSeek API 冒烟测试（需先在 .env 中配置 DEEPSEEK_API_KEY）
npm run smoke
```

## 安全说明

- `.env` 已加入 `.gitignore`，请勿提交真实的 API Key。
- 若使用 `src/server.mjs` 本地反代，默认仅监听 `127.0.0.1:8787`，请勿直接暴露至公网。

## License

[MIT](./LICENSE)
