# Loomy（讯飞）上游接入

把 **Loomy 网页端 / 桌面端**的登录态接成本项目的第二个上游，模型列表来自
上游实时目录，协议是**原生 OpenAI**（`messages` / `tools` / `reasoning_effort` /
图片 / 流式全支持），不需要任何字段改写。

## 一、两条鉴权通道（这是整件事的关键）

Loomy 的站点和模型网关是两套鉴权，混用会一直 401：

| 目标 | 地址 | 认什么 | 备注 |
| --- | --- | --- | --- |
| 站点 / 工作台 | `https://loomy.xunfei.cn` | cookie `loomy_web_session`（HttpOnly，约 14 天） | `/web/api/*`、`/api/workspace/*` |
| 模型网关（Core） | `https://loomyad.xunfei.cn/api/v1` | `token:` 头（`GET /models`）+ `Authorization: Bearer`（`POST /chat/completions`），值是 32 位 hex 的 **Core session** | 原生 OpenAI 协议 |

两者之间的桥，就是官方桌面端自己走的那一步（证据：安装包
`Contents/Resources/loomy-release.json` 的 `modelBaseUrl`，以及
`app/electron/auth-handlers.js` 里的 `client.request('model-session')`）：

```
POST {workspace}/api/workspace/auth/model-session     （带网页 cookie）
  → { userId, session, baseUrl: "https://loomyad.xunfei.cn/api/v1", expiresAt }
```

所以本项目**不保存、也不需要手工复制网关 token**：

```
Chrome 里的 loomy_web_session
        │  scripts/loomy-session.js（OpenCLI 浏览器桥读 HttpOnly cookie）
        ▼
~/.config/workbuddy-api/loomy-session.json（0600）
        │  src/lib/loomy-session.js 自动换 + 过期前 1 小时续期
        ▼
Core session（32 位 hex，约 14 天）→ https://loomyad.xunfei.cn/api/v1
```

注意 cookie 是 HttpOnly，页面里 `document.cookie` 读不到；能读的
`localStorage['e984eb3f1fe7b11']`（32 位 hex）**不是**网关会话，拿它去请求
`loomyad` 会得到 `{"code":"100002","desc":"登录已失效"}`。别浪费时间去试。

## 二、启用

```bash
# 1. 浏览器里登录 https://loomy.xunfei.cn/web（就一次），并让 OpenCLI 连上 Chrome
opencli doctor                    # extensionConnected: true 即可

# 2. 抓 cookie + 换 Core session + 网关校验，写到 ~/.config/workbuddy-api/loomy-session.json
node scripts/loomy-session.js

# 3. 重启代理，让 provider 注册进去
bin/wb restart                    # macOS launchd；手动起的用 npm start
```

`/health` 里应能看到：

```json
{
  "providers": [
    { "name": "codebuddy", "baseURL": "https://copilot.tencent.com" },
    {
      "name": "loomy",
      "baseURL": "https://loomyad.xunfei.cn/api/v1",
      "models": 6,
      "catalogError": null,
      "credential": { "configured": true, "cookieSource": "file", "coreSession": "a1b2c3…8f9e", "expiresAt": "2026-12-24T…" }
    }
  ]
}
```

没有 OpenCLI / 在服务器上部署时，手工喂 cookie：

```bash
node scripts/loomy-session.js --cookie 'loomy_web_session=<值>'
# 或者
LOOMY_WEB_COOKIE='loomy_web_session=<值>' npm start
LOOMY_WEB_SESSION='<值>' npm start        # 只给会话值也行
```

## 三、模型名怎么用

模型目录直接从网关 `GET /models` 拉（5 分钟缓存），代码里不写死任何 id。
`/v1/models` 与 `/v1/models/pi-catalog` 里 Loomy 的模型用**限定 id** 列出
（`loomy/GLM-5.3-Flash`，附带 `upstream_id`），这样同一份列表里不会出现两家
含义不同的同名模型：

| 写法 | 例子 | 说明 |
| --- | --- | --- |
| 限定 id（列表里的那个） | `loomy/GLM-5.3-Flash` | 推荐；目录没拉到时也一定能路由到 Loomy |
| 原始上游 id | `GLM-5.3-Flash` | 与网关 `GET /models` 一致 |
| 大小写不敏感 | `Hy4-Flash` / `hy4-flash` | 映射到目录里的真实 id |

图像/视频生成类模型（`doubao-seedream-*`、`Hy-Image-*`、`seedance-*`）不会出现在
`/v1/models` 里 —— 它们同样说 `openai_chat`，但返回的是媒体而不是文本。

路由是三层（`ProviderRegistry.resolveForModel`），目的是「谁声明的名字谁说了算」：

1. 精确命中某个 provider 声明的 alias → 该 provider
   （`glm-5.3-flash` 是 CodeBuddy alias，永远走 CodeBuddy）
2. provider 的 `claimsModelExact()`：与上游目录 id **大小写完全一致**
   （`GLM-5.3-Flash` → Loomy）
3. provider 的 `claimsModel()`：宽松匹配（大小写不敏感、`loomy/` 前缀），
   但**不会**去抢别的 provider 已声明的 alias（`GLM-5.3-FLASH` 因此回退默认 provider）

第 4 层兜底是默认 provider（`codebuddy`）。

## 四、请求指纹

网关会看请求像不像桌面端。`buildIdentityHeaders()` 复刻了
`app/src/adapters/models/official-provider-headers.js` + `client-identity.js`：

| 头 | 值 |
| --- | --- |
| `token` / `Authorization` | 同一个 Core session（两个都带：列表接口只认前者，补全接口只认后者） |
| `traceparent` | 每请求新生成 `00-<32hex>-<16hex>-01` |
| `ChatId` | **同一会话稳定**（按 system prompt + 首条 user 消息哈希派生）；网关按它汇总积分，`auto` 选模也认它 |
| `MsgId` / `TurnId` | 每请求新 UUID |
| `X-Loomy-Device-ID` | `LOOMY_DEVICE_ID` → 桌面端自己的 `~/.loomy/device-id` → 主机+用户哈希（一台机器一个） |
| `X-Loomy-Client` / `loomy-version` | `loomy-desktop/<version>`，默认 `2.0.0` |

实测这些头不是硬性必需（不带也能通），但带上更接近官方客户端，避免被风控当成脚本。

## 五、和 CodeBuddy 通道的差异

`src/routes/openai.js` 里按 provider 分流：

| 步骤 | CodeBuddy | Loomy |
| --- | --- | --- |
| 强制 `stream: true` + `stream_options.include_usage` | ✅ | ✅（网关支持，非流式由代理聚合） |
| `tool_choice` 强制字符串 | ✅ | ❌ 原样透传 |
| 工具 Schema 清洗（去 `anyOf`/`const`/`$schema`） | ✅ | ❌ 原样透传 |
| system prompt 替换 / 内容过滤 | ✅ | ❌ 原样透传 |
| `reasoning_content` → `reasoning` 改名 | ✅ | ❌ 保留（网关认 `reasoning_content`） |
| 独立 `web_search` 拦截 | ✅ | ❌（搜索接口属于 CodeBuddy） |
| 计费字段 | `usage.credit` → 日志 `¥` | `usage.points_consumed` → 日志 `◈`（见第六节） |
| 错误 401 | 直接 401 | 丢弃缓存凭证，下次请求自动重换 |

## 六、计费口径与日志

两家上游的计费单位不同，日志也分开记，**绝不混算**：

| 上游 | 上游字段 | 控制台列 | JSONL 字段 |
| --- | --- | --- | --- |
| CodeBuddy | `usage.credit` | `¥0.41` / 累计 `Σ¥4.46` | `credit` |
| Loomy | `usage.points_consumed` | `◈1` / 累计 `Σ◈2` | `points_consumed` |

`◈` 是「账号积分」，不是钱：它按模型倍率从你的 Loomy 账号扣，混进 `Σ¥` 会让历史金额失真，
所以两者各占一组固定宽度的列，表格对齐不变。JSONL 里还多了 `provider` 字段 ——
只看模型名分辨不出 `glm-5.3-flash`（CodeBuddy）和 `GLM-5.3-Flash`（Loomy）。

```bash
# 只看 Loomy 的调用
grep '"provider":"loomy"' logs/requests.jsonl | tail -20
# 累计消耗了多少积分
python3 -c "import json;print(sum(json.loads(l).get('points_consumed') or 0 for l in open('logs/requests.jsonl')))"
```

## 七、积分余额（`GET /v1/loomy/credit`）

只读快照，免鉴权、只在本机可用；输出里没有 cookie、没有 Core session。

```bash
curl -s 'http://127.0.0.1:3456/v1/loomy/credit' | jq
curl -s 'http://127.0.0.1:3456/v1/loomy/credit?refresh=1&limit=50'   # 立即刷新 + 取 50 条流水
```

```json
{
  "provider": "loomy",
  "unit": "points",
  "balance": 6500,             // 永久积分
  "dailyBalance": 4807,        // 今日额度剩余
  "availableBalance": 11307,   // 可用合计
  "today": { "date": "2026-12-10", "points": 24, "records": 12, "complete": false },
  "ledger": [
    { "at": "2026-12-10T07:32:06.000Z", "model": "spark-x2.6", "points": 1,
      "direction": "debit", "source": "daily", "description": "模型调用扣分", "balanceAfter": 11287 }
  ],
  "totalRecords": 102,
  "activated": false,
  "cached": false,
  "fetchedAt": "2026-12-10T07:32:10.000Z"
}
```

- 数据来自网关 `GET /points/records?pageSize=N&pageNo=1`（+ `GET /points/activation`）。
- `today.date` 用网关的 **UTC+8 计费周期**算，不是本机时区；`today.complete: false` 表示今天流水超过一页，
  `today.points` 只是本页合计（`?limit=` 最大 100）。
- 默认缓存 `LOOMY_CREDIT_TTL_MS`（30 秒），`?refresh=1` 绕过。
- 网关凭证 401 时会自动重换一次；业务错误（`code != 000000`）按网关原文返回。

## 八、排障

上游自己返回的错误体现在会原样透传给客户端（`message` + `provider` + `upstream_status` +
`upstream_code`），不用再靠猜：

```json
{"error":{"message":"Upstream error (503): 该模型服务暂时不可用，请切换其他模型试试",
          "type":"upstream_error","provider":"loomy","upstream_status":503,
          "upstream_code":"no_provider_error"}}
```

等响应头的上限可用 `UPSTREAM_CONNECT_TIMEOUT_MS` 调整（默认 60000；Loomy 冷启动实测
40–60s，正好压在旧默认值边缘，容易把「慢」误判成「挂」）。


| 现象 | 原因 / 处理 |
| --- | --- |
| `/v1/models` 没有 loomy 行，`/health` 里 `credential.configured: false` | 没有 cookie：跑 `node scripts/loomy-session.js`，或设 `LOOMY_WEB_COOKIE` |
| `Loomy 换取网关凭证失败（UNAUTHENTICATED）` | 网页登录过期了：浏览器重新登录 loomy.xunfei.cn，再跑脚本 |
| `Loomy 换取网关凭证失败（网络）` | 连不上 `loomy.xunfei.cn`（代理/VPN），或 `LOOMY_WORKSPACE_BASE_URL` 写错 |
| `origin 未绑定当前账号` | 这是**网页端** `/web/api/chat/completions` 的报错。本项目走的是网关，不该出现；出现了说明在手工调网页接口，别走那条路 |
| 模型列表 `catalogError` 非空 | 网关 `GET /models` 失败（401/网络）；`loomy/<id>` 前缀仍可路由，等凭证续期或手动 `node scripts/loomy-session.js` |
| `Upstream error (503): 该模型服务暂时不可用，请切换其他模型试试`（`upstream_code: no_provider_error`） | **Loomy 侧的模型后端整体没有可用 provider**，所有模型一起挂，`GET /models` 与 `/points/balance` 仍然正常。这不是代理问题，只能等它恢复或先用 CodeBuddy 模型 |
| `Upstream connect timeout (…ms) — loomy (loomyad.xunfei.cn) sent no response headers yet…` | 网关在**排队**，不是拒绝。2026-12-10 实测：闲时 2~4s，忙时首个字节 **72s / 92s / 120s+** 不等，期间没有扣分、没有 429、`/models` 和 `/points/*` 一直 200。Loomy 的预算默认 `LOOMY_CONNECT_TIMEOUT_MS=180000`（CodeBuddy 仍是 60s），排队更久就再调大 |
| 网页端 `/web/api/chat/completions` 也慢到 70s+ | 同一个队列，说明是全平台排队，不是代理或凭证问题。`GET /v1/loomy/credit` 可以确认上游还在正常扣分 |
| 想看 Loomy 剩多少积分 | `curl -s https://loomyad.xunfei.cn/api/v1/points/balance -H "token: <core session>"` → `{balance, dailyBalance, availableBalance}` |
| 响应里 `usage.points_consumed` 提示扣积分 | 正常，按倍率消耗账号积分；日志只记 usage，不记凭证 |

## 九、安全

- `~/.config/workbuddy-api/loomy-session.json` 是登录态（0600），**别提交、别外传**；
  `.gitignore` 已排除同名文件。
- 日志、`/health`、`/v1/models` 只输出打码 session（`a1b2c3…8f9e`）。
- 代理不校验下游 key；服务只监听 `127.0.0.1`。
- 凭证由你自己账号的合法登录换取，不涉及任何破解或共享。
