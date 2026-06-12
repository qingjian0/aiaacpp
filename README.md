# AACP — AI Agent Control Platform

> 统一管理 Claude Code / Codex / Gemini CLI / OpenCode 等 AI 应用  
> 统一管理 OpenAI / Anthropic / DeepSeek / Ollama 等 Provider  
> 统一管理 MCP / Prompt / Skills  
> 配置一次，全局同步

---

## 功能亮点

- **Provider 中心**：统一管理所有 LLM Provider（API Key / Endpoint / 路由 / Fallback）
- **应用中心**：统一管理 AI 应用（Claude Code / Codex / Gemini CLI / OpenCode），一键绑定 Provider
- **AI Gateway**：统一入口，支持路由 / Fallback / 成本追踪 / Token 统计
- **MCP 中心**：统一管理 Filesystem / GitHub / Browser 等 MCP 服务器，自动同步到各应用
- **桌面 UI**：Electron + React，零配置使用

---

## 项目架构

```
aacp/
├── packages/
│   └── core/              # 领域模型 + SQLite CRUD
│
├── services/
│   ├── gateway/           # AI Gateway（路由 / Fallback / 成本追踪）
│   └── runtime/           # 应用 Runtime Adapter（Claude Code / Codex 等配置同步）
│
└── apps/
    └── desktop-ui/        # Electron + React 桌面应用
        ├── electron/      # Electron 主进程 + Preload
        └── src/ui/        # React UI（通过 CDN，无需额外打包）
```

核心流程：

```
用户在 UI 添加 Provider
    ↓
Control Plane → 写入 SQLite
    ↓
用户绑定应用到 Provider
    ↓
syncApplicationProvider() 被调用
    ↓
ClaudeCodeAdapter.syncProvider()
    ↓
写入 ~/.anthropic/claude.json
```

---

## 快速开始

### 环境要求

- Node.js ≥ 20
- npm ≥ 9（支持 workspaces）

### 安装与运行

```bash
# 1. 安装依赖（会自动安装所有 workspace 子包）
npm install

# 2. 构建所有子包
npm run build

# 3. 启动桌面应用
npm start
```

### 使用流程

1. **启动后**进入仪表盘
2. 打开 **Provider 中心** → 添加一个 Provider（名称 / 类型 / API Key / Endpoint）
3. 点击 **测试连接** 验证配置
4. 打开 **应用中心** → 添加应用（Claude Code / Codex 等）→ 选择要绑定的 Provider
5. 打开 **Gateway 测试** → 发送消息测试调用是否正常
6. （可选）打开 **MCP 中心** → 添加 Filesystem / GitHub 等 MCP 服务器
7. （可选）打开 **日志中心** → 查看同步日志和成本分析

### 配置文件路径

| 应用 | 默认配置路径 |
|------|-------------|
| Claude Code | `~/.anthropic/claude.json` |
| Codex | `~/.codex/config.json` |
| Gemini CLI | `~/.gemini/config.json` |
| OpenCode | `~/.opencode/config.json` |

> 每次在 AACP 中修改 Provider / MCP 配置时，上述文件会自动更新，并备份上一版（`.aacp-backup.时间戳`）

---

## API Key 安全

- API Key 通过 AES-256-GCM 加密存储在 `~/.aacp/data/credentials.db`
- 主密码首次启动时设置，用于加密 / 解密所有密钥
- 同步到各应用配置文件时解密，落盘即加密（不在日志 / 同步文件中以明文存储）

---

## 主要模块

### packages/core

领域模型 + SQLite 持久化层

```typescript
import {
  createProvider,
  listProviders,
  updateProvider,
  deleteProvider,
  createApplication,
  bindApplication,
  listApplications,
  createMCPResource,
  getMCPResources,
  gatewayChat,
  logSync,
} from "@aacp/core";
```

### services/gateway

AI Gateway，提供 Provider 路由 / Fallback / 成本追踪

```typescript
import { gatewayChat, testProvider } from "@aacp/gateway";

const response = await gatewayChat({
  messages: [{ role: "user", content: "你好" }],
  providerId: "prov_xxx", // 可选：留空走路由 / fallback
});

console.log(response.content);
console.log(response.tokens.total, "tokens");
console.log("$" + response.cost.toFixed(6));
```

### services/runtime

应用配置同步适配器

```typescript
import { syncApplicationProvider, syncApplicationMCP } from "@aacp/runtime";

// 将 Provider 配置同步到指定应用
const result = await syncApplicationProvider("app_xxx", "prov_xxx");
console.log(result.success, result.message);

// 将 MCP 配置同步到指定应用
const mcpResult = await syncApplicationMCP("app_xxx");
```

### apps/desktop-ui

Electron + React 桌面 UI

- 通过 `contextBridge` 暴露安全 API（`window.aacp`）
- React 通过 CDN 加载，无需 Webpack / Vite 打包

---

## 支持的 Provider

| Provider | 类型 | Endpoint 示例 |
|----------|------|--------------|
| OpenAI | openai | `https://api.openai.com/v1` |
| Anthropic | anthropic | `https://api.anthropic.com/v1` |
| Google Gemini | gemini | `https://generativelanguage.googleapis.com/v1beta` |
| DeepSeek | deepseek | `https://api.deepseek.com/v1` |
| OpenRouter | openrouter | `https://openrouter.ai/api/v1` |
| SiliconFlow | siliconflow | `https://api.siliconflow.cn/v1` |
| Groq | groq | `https://api.groq.com/openai/v1` |
| Together | together | `https://api.together.xyz/v1` |
| Fireworks | fireworks | `https://api.fireworks.ai/inference/v1` |
| Ollama（本地） | ollama | `http://localhost:11434/v1` |
| LM Studio（本地） | lmstudio | `http://localhost:1234/v1` |
| vLLM（本地） | vllm | `http://localhost:8000/v1` |
| LocalAI（本地） | localai | `http://localhost:8080/v1` |

所有 OpenAI 兼容的 Provider（Ollama / LM Studio / vLLM / LocalAI / OpenRouter 等）都通过 OpenAI 兼容适配器统一处理。

---

## 支持的应用

| 应用 | Adapter | 配置同步 | MCP 同步 | 一键启动 |
|------|---------|---------|---------|--------|
| Claude Code | `ClaudeCodeAdapter` | ✅ | ✅ | 计划中 |
| Codex | `CodexAdapter` | ✅ | ✅ | 计划中 |
| Gemini CLI | `GeminiCLIAdapter` | ✅ | ✅ | 计划中 |
| OpenCode | `OpenCodeAdapter` | ✅ | - | 计划中 |

要添加新应用支持：在 `services/runtime/src/adapters.ts` 实现 `AppRuntimeAdapter` 接口并注册到 Registry。

---

## 目录树

```
aacp/
├── package.json          # npm workspaces 根
├── tsconfig.base.json    # 基础 TS 配置
├── .gitignore
├── README.md
│
├── packages/
│   └── core/
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── types.ts           # 领域模型
│           ├── db.ts              # SQLite + 迁移
│           ├── provider-repo.ts   # Provider CRUD
│           ├── application-repo.ts # Application CRUD
│           ├── resource-repo.ts   # MCP / Prompt / Skill 统一 Resource
│           ├── policy-repo.ts     # Policy Bundle + 日志
│           └── index.ts
│
├── services/
│   ├── gateway/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── adapters.ts        # Provider Adapter(OpenAI/Anthropic/Gemini)
│   │       ├── engine.ts          # Gateway 路由/Fallback/成本
│   │       └── index.ts
│   │
│   └── runtime/
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── adapters.ts        # 应用适配器(ClaudeCode/Codex/Gemini/OpenCode)
│           └── index.ts
│
└── apps/
    └── desktop-ui/
        ├── package.json
        ├── tsconfig.json
        ├── tsconfig.electron.json
        ├── electron/
        │   ├── main.ts            # Electron 主进程 + IPC
        │   └── preload.ts         # contextBridge 暴露 API
        └── src/ui/
            ├── index.html
            ├── styles.css
            └── app.jsx            # React UI（通过 CDN）
```

---

## 开发建议

### 1. 先跑通最小闭环

```bash
npm install
npm run build
npm start
```

在打开的窗口中：

- 添加一个 Provider（如 OpenAI / DeepSeek / Ollama 本地）
- 测试连接
- 添加一个 Application（Claude Code）并绑定 Provider
- 检查 `~/.anthropic/claude.json` 是否被正确写入

### 2. 测试 Gateway

```bash
# 在 UI 中进入 Gateway 测试页面
# 或通过代码：
node -e "
import('@aacp/core').then(core => {
  // core.getProviders() ... etc
});
"
```

### 3. 添加新应用支持

在 `services/runtime/src/adapters.ts` 添加一个新的 `AppRuntimeAdapter`：

```typescript
export const MyAppAdapter: AppRuntimeAdapter = {
  type: "my-app",
  displayName: "My App",
  defaultConfigPath: (platform) => "~/.my-app/config.json",
  syncProvider(configPath, provider, options) { ... },
  syncMCP(configPath, mcps) { ... },
};

// 在文件末尾的 registry 注册：
_registry.set(MyAppAdapter.type, MyAppAdapter);
```

### 4. 添加新 MCP 类型

MCP 是统一 Resource 的一种 `kind: "mcp"`，已在 resource-repo 支持。  
只需：

```typescript
createMCPResource("Filesystem", {
  command: "npx",
  args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
  transport: "stdio",
});
```

---

## 开发路线图

### Phase 1（已实现）

- ✅ Provider CRUD（13 种 Provider 类型）
- ✅ Application CRUD + Provider 绑定
- ✅ AI Gateway（路由 / Fallback / 成本追踪）
- ✅ SQLite 持久化 + 迁移系统
- ✅ 应用配置同步适配器（Claude Code / Codex / Gemini CLI / OpenCode）
- ✅ Electron 桌面 UI（5 个页面：Dashboard / Provider / App / Gateway / MCP / 日志）

### Phase 2（计划中）

- ⬜ 自动发现已安装的 AI 应用
- ⬜ MCP 实时启停（子进程管理）
- ⬜ Prompt / Skill Resource 完整支持
- ⬜ Agent 对话界面（直接对话，不依赖外部应用）
- ⬜ 主密码 + AES-256-GCM 完整加密

### Phase 3（远景）

- ⬜ Mother Agent（任务分解 / 多 Agent 编排）
- ⬜ Knowledge Plane（本地知识库 + 向量化检索）
- ⬜ Workflow Engine（DAG 工作流）

---

## 架构要点

- **分层解耦**：UI ↔ Control Plane ↔ Runtime ↔ Infrastructure
- **统一 Resource 模型**：MCP / Prompt / Skill / Agent 全部是 Resource（`kind` 区分）
- **统一 Provider 适配**：OpenAI 兼容 / Anthropic / Gemini 三套适配器覆盖 13+ Provider
- **写前备份**：每次同步配置前会生成 `.aacp-backup.时间戳` 备份
- **成本追踪**：每次 Gateway 调用会记录 Token / 成本 / 延迟

---

## 许可证

MIT
