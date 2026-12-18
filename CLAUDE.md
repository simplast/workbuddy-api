# AGENT.md — workbuddy-api

## 项目定位

多上游本地 API 代理服务。把 CodeBuddy（默认）与 Loomy/讯飞（可选）两家上游封装成同一个 OpenAI 兼容端点，供 Vercel AI SDK / Pi / 任意 OpenAI 客户端使用。

## 技术栈

- **运行时**: Node.js (ESM)
- **框架**: Express 5.x
- **依赖**: express, dotenv
- **默认端口**: 3456

## 目录结构

```
src/
├── index.js              # Express 路由注册（/health /v1/models /v1/models/pi-catalog）
├── config.js             # 环境变量配置 + provider 注册
├── routes/
│   └── openai.js         # POST /v1/chat/completions（按 provider 分流适配）
├── lib/                  # 工具：upstream, loomy-session, logger, normalize, prompt, sse, debug, product-config
└── providers/            # 上游 provider：base, codebuddy, loomy, registry
```

## 启动命令

```bash
npm run dev    # 开发，--watch 热重载
npm start      # 生产
```

## API 端点

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/v1/chat/completions` | OpenAI 兼容，支持 stream，思考档位原样透传 |
| GET  | `/v1/models` | 模型列表（CodeBuddy 目录 + Loomy 上游实时目录） |
| GET  | `/v1/models/pi-catalog` | Pi 可直接使用的 provider 配置片段（`?provider=name`） |
| GET  | `/health` | 健康检查（含各 provider 状态与打码凭证信息） |
| GET  | `/v1/loomy/credit` | Loomy 积分快照：余额 + 今日消耗 + 最近流水（`?refresh=1`、`?limit=N`） |

## 环境变量

必须配置 `CODEBUDDY_API_KEY`，否则服务启动时会报错退出。

| 变量 | 必填 | 说明 |
|------|------|------|
| `CODEBUDDY_API_KEY` | 是 | CodeBuddy API Key |
| `CODEBUDDY_BASE_URL` | 否 | 默认 `https://www.codebuddy.ai` |
| `CODEBUDDY_MODELS` | 否 | 逗号分隔的模型别名，默认 `default-model` |
| `CODEBUDDY_TARGET_MODEL` | 否 | 实际上游模型名（别名未设映射时默认原样传递） |
| `DEFAULT_MODEL` | 否 | 默认模型 |
| `MODELS_VISIBLE` | 否 | `/v1/models` 与 `pi-catalog` 的展示白名单（逗号分隔，支持 `*`），只影响列表不影响路由 |
| `PORT` | 否 | 默认 3456 |
| `HOST` | 否 | 默认 127.0.0.1 |

## Loomy（讯飞）上游（可选）

原生 OpenAI 网关 `https://loomyad.xunfei.cn/api/v1`，无需任何协议改写。
凭证是 **网页 cookie → Core session** 的两段式（详见 [docs/loomy-upstream.md](docs/loomy-upstream.md)）：

```bash
node scripts/loomy-session.js     # 读浏览器 HttpOnly cookie → 换 Core session → 写 ~/.config/workbuddy-api/loomy-session.json
```

| 变量 | 必填 | 说明 |
|------|------|------|
| `LOOMY_WEB_COOKIE` / `LOOMY_WEB_SESSION` | 否 | 没有浏览器时直接喂会话（有其一即启用 Loomy） |
| `LOOMY_SESSION_FILE` | 否 | 默认 `$XDG_CONFIG_HOME/workbuddy-api/loomy-session.json` |
| `LOOMY_MODEL_BASE_URL` | 否 | 默认 `https://loomyad.xunfei.cn/api/v1` |
| `LOOMY_WORKSPACE_BASE_URL` | 否 | 默认 `https://loomy.xunfei.cn`（换凭证用） |
| `LOOMY_DEVICE_ID` / `LOOMY_CLIENT_VERSION` | 否 | 请求指纹，默认复用 `~/.loomy/device-id` / `2.0.0` |
| `LOOMY_CREDIT_TTL_MS` | 否 | `/v1/loomy/credit` 缓存，默认 30000 |
| `LOOMY_CONNECT_TIMEOUT_MS` | 否 | 等 Loomy 响应头上限，默认 180000（网关排队时 70~120s+ 才回首字节） |

模型名：上游 id（`GLM-5.3-Flash`）、小写（`glm-5.3-flash`）、`loomy/` 前缀三种写法都可用。
未配置 cookie 时 provider 不注册，不影响 CodeBuddy 通道。

## Provider 架构

两个上游：CodeBuddy（默认，`provider` 基类 + CLI 指纹头 `buildCliHeaders()`）与 Loomy（可选，原生 OpenAI 网关）。
`ProviderRegistry.resolveForModel` 两遍匹配：先精确 alias（`CODECBUDDY_MODELS`），再
`claimsModel()` 谓词（`loomy/` 前缀 / Loomy 目录匹配），最后回退默认 provider。

**CodeBuddy provider 要点：**
1. `src/providers/codebuddy.js` 继承 `OpenAIProvider`，重写 `resolveURL()`（/v2 路径）与 `buildHeaders()`（CLI 指纹头）
2. 在 `src/config.js` 中按 `CODEBUDDY_API_KEY` 条件实例化

**Loomy provider 要点：**
1. `src/providers/loomy.js` 继承 `OpenAIProvider`，`buildHeaders()` 是 async（每次请求可能要换新凭证），由 `lib/upstream.js` `await`
2. `lib/loomy-session.js` 管理 cookie → Core session 的换取与续期，401 时 `postResponse` 主动失效缓存
3. 路由层按 provider 名称分流：工具 Schema 清洗、prompt 替换、`reasoning_content` 改名、web_search 拦截都只对 CodeBuddy 生效
4. 计费口径不同，日志分开记：CodeBuddy 用 `usage.credit`（`¥`/`Σ¥`），Loomy 用 `usage.points_consumed`（`◈`/`Σ◈`），JSONL 里都带 `provider` 字段

## 使用示例

```js
import { createOpenAI } from '@ai-sdk/openai';

const local = createOpenAI({
  baseURL: 'http://127.0.0.1:3456/v1',
  apiKey: 'dummy',  // proxy 已注入真实 token
});

const result = await local.chat('default-model-lite').generate('Hello');
```

## 更多文档

- [docs/loomy-upstream.md](docs/loomy-upstream.md) — Loomy/讯飞接入：网页 cookie → Core session 换取链路、请求指纹、模型路由、排障
- [docs/codebuddy-thinking-analysis.md](docs/codebuddy-thinking-analysis.md) — CodeBuddy thinking/reasoning 机制逆向分析（`reasoning_effort` vs `thinking` 参数格式）
- [docs/design-decisions.md](docs/design-decisions.md) — 关键设计决策（SSE 清洗、prompt 替换等）
- [docs/request-paths.md](docs/request-paths.md) — 请求链路详解
- [docs/provider-guide.md](docs/provider-guide.md) — Provider 架构详解

*（内容由AI生成，仅供参考）*
