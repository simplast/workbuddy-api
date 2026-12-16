# Provider 架构详解

## 架构设计

项目有两个上游 provider：

| provider | 上游 | 协议 | 适用 |
| --- | --- | --- | --- |
| `codebuddy`（默认） | `https://copilot.tencent.com/v2/chat/completions` | OpenAI 变体 | 需要 CLI 指纹头 + prompt 替换 |
| `loomy`（可选） | `https://loomyad.xunfei.cn/api/v1/chat/completions` | 原生 OpenAI | 讯飞 Loomy，凭证靠网页 cookie 换 |

```
Provider (基类)
  ├── resolveURL()                    # 标准端点 URL
  ├── buildHeaders(body) → headers    # 协议头（可以是 async：Loomy 每次可能要换凭证）
  ├── resolveModel(alias) → real      # 模型名映射
  ├── claimsModel(model) → bool       # 可选：动态目录/前缀认领（非硬列别名）
  ├── preRequest(body) → body         # 同步：body 改写
  ├── preRequestAsync(body)           # 异步：限流等待
  ├── postResponse(response)          # 观察响应状态（Loomy 在这里丢失效凭证）
  └── on429() / onSuccess()           # 状态反馈

OpenAIProvider  extends Provider  (协议头: Bearer; URL: /v1/chat/completions)

CodeBuddyProvider extends OpenAIProvider   # + CLI 请求头伪装 + /v2 路径
LoomyProvider     extends OpenAIProvider   # + token/Bearer 双头 + 桌面端指纹 + 动态模型目录
```

> **历史**：曾支持 NVIDIA provider 与 Anthropic 协议（`AnthropicProvider`），均已删除。`src/providers/base.js` 不再包含 anthropic 协议分支。

## Provider 层与路由层的职责边界

### Provider 层（`src/providers/`）

- 拼出正确的上游 URL（`resolveURL` → `/v2/chat/completions`）
- 注入 CLI 指纹请求头（`buildHeaders`，见 `buildCliHeaders`）
- 做模型名 alias → 真实模型名映射（`preRequest`）

### 路由层（`src/routes/openai.js`）

- 消息规范化（通用的 assistant 数组→字符串、tool arguments→JSON 串）
- CodeBuddy 专属：prompt 替换、内容清洗、工具 Schema 清洗、`reasoning_content`→`reasoning` 改名、web_search 拦截
- 强制流式 + SSE 空字段清洗（两个上游都是流式，非流式请求由代理聚合）

## 模型注册

在 `src/config.js` 中：

- `CODECBUDDY_API_KEY` 存在时实例化 `CodeBuddyProvider`，alias 来自 `CODECBUDDY_MODELS`；
- 存在 Loomy 凭证（`LOOMY_WEB_COOKIE` / `LOOMY_WEB_SESSION` / `~/.config/workbuddy-api/loomy-session.json`）时
  额外实例化 `LoomyProvider`，模型目录由上游 `GET /models` 实时提供（5 分钟缓存），不硬编码。

`ProviderRegistry.resolveForModel` 三层匹配，保证「谁声明的名字谁说了算」：

1. 精确 alias（CodeBuddy 的 `CODECBUDDY_MODELS`）
2. `claimsModelExact()`：与上游目录 id 大小写完全一致（`GLM-5.3-Flash` → Loomy）
3. `claimsModel()`：宽松匹配（大小写不敏感、`loomy/` 前缀），但跳过别的 provider 已声明的 alias

第 4 层兜底默认 provider（`codebuddy`）。三层是必需的：Loomy 的目录匹配是大小写不敏感的，
若与 alias 同权，`glm-5.3-flash`（CodeBuddy alias）会被 Loomy 的 `GLM-5.3-Flash` 抢走。
`/v1/models` 里 Loomy 的模型用 `loomy/<id>` 限定 id 列出，避免同一份列表出现两家同名模型。

Loomy 的凭证链路与指纹细节见 [loomy-upstream.md](loomy-upstream.md)。

## Provider 配置（环境变量）

```bash
CODEBUDDY_API_KEY=...
CODEBUDDY_BASE_URL=https://www.codebuddy.ai   # 或 https://copilot.tencent.com
CODEBUDDY_MODELS=default,glm-5.1
CODEBUDDY_TARGET_MODEL=actual-upstream-model
CODEBUDDY_CLI_VERSION=2.110.0   # 覆盖自动检测的 CLI 版本
```

## 关键不变量

- 上游协议固定为 OpenAI Chat Completions，无第二协议
- 路由层固定走 CodeBuddy 适配栈，无纯透传分支
- CLI 指纹头等副作用全部封装在 provider 内，对 `fetchUpstream` 的调用方透明
