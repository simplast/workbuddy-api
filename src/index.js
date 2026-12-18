import express from "express";
import http from "http";
import https from "https";
import fs from "fs";
import { config } from "./config.js";
import { getModels } from "./models.js";
import { upstreamURLFor } from "./lib/upstream.js";
import { filterVisibleModels } from "./lib/visible-models.js";
import { handleChatCompletions } from "./routes/openai.js";

const app = express();

// 请求体上限按 base64 图片的体积定，纯文本根本用不到这么多；不超过 8mb 也不是拍脑袋——
// 它被内存卡住。
//
// 下限：下游（Pi）把每张图压到 512 KiB base64 才放进历史，8mb 能装下约 15 张，
// 足够一次带图的请求；5mb 会在第二张未压缩的截图（3–4 MB base64）就 413。
//
// 上限：解析、bodyHash 序列化、fetch 再序列化各留一份副本，实测 14.7 MB 的 body
// 让 RSS 从 73 MB 冲到 283 MB（≈ body 的 14 倍），而服务以 --max-old-space-size=256
// 运行。 8mb 的峰值约 185 MB，留得下余量；要再抬限必须先抬堆上限，两者是同一个决定。
const MAX_BODY = "8mb";

app.use(express.json({ limit: MAX_BODY }));

// Pi 的思考档位枚举（packages/ai/src/types.ts 的 ThinkingLevel，加 off）。
// 与 CodeBuddy 客户端 i18n 里的 efforts 一致：minimal/low/medium/high/xhigh/max。
const PI_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

// 健康检查
app.get("/health", async (_req, res) => {
  const providerStatus = await Promise.all(
    config.providers.list().map(async (p) => {
      if (typeof p.describe !== "function") return { name: p.name, baseURL: p.baseURL };
      // Token catalogs are already cached by the provider; this never blocks.
      return p.describe();
    }),
  );
  res.json({
    status: "ok",
    defaultProvider: config.providers.defaultProviderName,
    upstream: upstreamURLFor(config.defaultModel),
    defaultModel: config.defaultModel,
    providers: providerStatus,
  });
});

/**
 * Full model list: the CodeBuddy catalog plus whatever each provider serves.
 * `getModels()` returns its cached array, so it is copied before merging.
 *
 * Secondary providers are listed under a qualified id (`loomy/GLM-5.3-Flash`).
 * Their raw upstream ids still route here (see ProviderRegistry), but the
 * qualified form removes every ambiguity with a CodeBuddy alias of the same
 * name — e.g. CodeBuddy's `glm-5.3-flash` vs Loomy's `GLM-5.3-Flash`.
 */
async function allModels() {
  // The CodeBuddy catalog is only advertised when that provider is registered:
  // a Loomy-only deployment must not list models it cannot serve.
  const hasCodeBuddy = config.providers.list().some((p) => p.name === "codebuddy");
  const models = hasCodeBuddy ? [...getModels()] : [];
  for (const provider of config.providers.list()) {
    if (typeof provider.listModels !== "function") continue;
    try {
      const own = await provider.listModels();
      for (const m of own) {
        models.push({
          ...m,
          provider: provider.name,
          upstreamId: m.id,
          listedId: `${provider.name}/${m.id}`,
        });
      }
    } catch (err) {
      console.error(`[models] ${provider.name}: ${err.message}`);
    }
  }
  const listed = models.map((m) => (m.listedId ? m : { ...m, upstreamId: m.id, listedId: m.id }));
  // MODELS_VISIBLE 裁剪只作用于列表展示，上游目录本身照常加载（路由不受影响）。
  return filterVisibleModels(listed);
}

// 列出可用模型
app.get("/v1/models", async (_req, res) => {
  const models = await allModels();
  res.json({
    object: "list",
    data: models.map((m) => ({
      id: m.listedId,
      object: "model",
      created: Date.now(),
      owned_by: m.provider || "codebuddy",
      ...(m.provider ? { upstream_id: m.upstreamId } : {}),
      name: m.name,
      credits: m.credits,
      description: m.description,
      description_zh: m.descriptionZh,
      max_input_tokens: m.maxInputTokens,
      max_output_tokens: m.maxOutputTokens,
      supports_images: m.supportsImages,
      supports_tool_call: m.supportsToolCall,
      supports_reasoning: m.supportsReasoning,
      supported_efforts: m.supportedEfforts,
      default_effort: m.defaultEffort,
      can_disable_thinking: m.canDisableThinking,
      off_effort: m.offEffort,
    })),
  });
});

// 供下游 Agent CLI（如 Pi）直接使用的模型目录片段。
// 把上游的档位口径原样映射成 Pi 的 thinkingLevelMap，避免两边各写一份导致漂移。
// 用法：pi models.json 里 providers.<name>.models 填这段，或 ?provider=name 取整份配置。
app.get("/v1/models/pi-catalog", async (req, res) => {
  const models = await allModels();
  const baseURL = `${req.protocol}://${req.get("host")}/v1`;
  const entries = models.map((m) => {
    // Pi 档位 → 上游档位值。上游未声明 supportedEfforts 时只保留开关（不写 map）。
    //
    // off 必须给一个真实的 provider 值：Pi 对 null 的处理是「不发 reasoning_effort」，
    // 而上游收不到参数就照自己的默认档跑（hy4/hy3 默认 high），于是「关思考」实际
    // 只是「按 high 思考」——一句话问候 30 秒的根源。
    const thinkingLevelMap = m.supportedEfforts
      ? Object.fromEntries(
          PI_THINKING_LEVELS.map((level) => [
            level,
            level === "off"
              ? m.offEffort ?? null
              : m.supportedEfforts.includes(level)
                ? level
                : null,
          ]),
        )
      : undefined;

    return {
      id: m.listedId,
      name: m.name || m.id,
      reasoning: !!m.supportsReasoning,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      input: m.supportsImages ? ["text", "image"] : ["text"],
      contextWindow: m.maxInputTokens || 128000,
      maxTokens: m.maxOutputTokens || 16384,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
  });

  if (req.query.provider) {
    const providerName = String(req.query.provider);
    return res.json({
      providers: {
        [providerName]: {
          name: providerName,
          baseUrl: baseURL,
          api: "openai-completions",
          // Proxy 不校验 key，随意占位；需要真实值时用 ?apiKey= 传入。
          apiKey: String(req.query.apiKey || "proxy-injected"),
          compat: { supportsStore: false, supportsReasoningEffort: true },
          models: entries,
        },
      },
    });
  }

  res.json(entries);
});

// Loomy 积分快照（只读）：余额 + 今日消耗 + 最近流水。
// 上游 /points/records 是一次真实后端查询，所以默认缓存 30 秒（LOOMY_CREDIT_TTL_MS）；
// 加 ?refresh=1 立即刷新，?limit=N 指定流水条数（1..100）。
//
// 只读、免鉴权，和 /health 一样只在本机可用；输出里没有 cookie、没有 Core session。
app.get("/v1/loomy/credit", async (req, res) => {
  const loomy = config.loomy;
  if (!loomy) {
    return res.status(404).json({
      error: {
        type: "not_configured",
        message:
          "Loomy provider is not configured. Run `node scripts/loomy-session.js`, then restart the proxy.",
      },
    });
  }

  const refresh = ["1", "true", "yes"].includes(String(req.query.refresh || "").toLowerCase());
  try {
    const credit = await loomy.getCredit({ refresh, limit: req.query.limit });
    res.json(credit);
  } catch (err) {
    const status = Number(err?.status) >= 400 ? Number(err.status) : 502;
    console.error(`[loomy/credit] ${status}: ${err?.message || err}`);
    res.status(status).json({
      error: {
        type: "loomy_credit_error",
        message: err?.message || "Loomy credit query failed",
        provider: "loomy",
        ...(err?.code ? { upstream_code: String(err.code) } : {}),
      },
    });
  }
});

// OpenAI-compatible chat completions
app.post("/v1/chat/completions", handleChatCompletions);

// 405 for known paths with wrong method, 404 for unknown
app.use((req, res) => {
  const knownPaths = ["/v1/chat/completions"];
  if (knownPaths.includes(req.path) && req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res
      .status(405)
      .json({
        error: { message: `Method ${req.method} not allowed on ${req.path}` },
      });
  }
  res
    .status(404)
    .json({
      error: {
        message: "Use POST /v1/chat/completions, or GET /v1/models",
      },
    });
});

// ─── body-parser errors ─────────────────────────────────────────────────────
// Express 默认把这些错误渲染成 HTML 错误页，下游 agent 只能看到一坨
// "413 <!DOCTYPE html>…"，和上游故障、网络故障混在一起没法分辨。改回 OpenAI 的
// JSON 形状，把可操作的信息（上限、该压图）直接写进 message。
app.use((err, _req, res, _next) => {
  const status = err.status || err.statusCode || 500;

  if (status === 413) {
    return res.status(413).json({
      error: {
        type: "payload_too_large",
        message:
          `Request body exceeds the proxy limit of ${MAX_BODY}. ` +
          "Images travel as base64, so compress or drop them before retrying.",
      },
    });
  }

  if (err.type === "entity.parse.failed") {
    return res.status(400).json({
      error: { type: "invalid_json", message: "Request body is not valid JSON." },
    });
  }

  console.error("[unhandled]", err);
  res.status(status).json({
    error: { type: "proxy_error", message: err.message || "Internal proxy error" },
  });
});

// ─── Start ──────────────────────────────────────────────────────────────────
function startServer() {
  const providers = config.providers
    .list()
    .map((p) => p.name)
    .join(", ");

  http.createServer(app).listen(config.port, config.host, () => {
    console.log(`
  ✦ workbuddy-api proxy running

  OpenAI:    http://${config.host}:${config.port}/v1/chat/completions`);

    if (config.httpsEnabled) {
      try {
        const privateKey = fs.readFileSync(config.httpsKeyPath, "utf8");
        const certificate = fs.readFileSync(config.httpsCertPath, "utf8");
        const credentials = { key: privateKey, cert: certificate };
        https.createServer(credentials, app).listen(config.httpsPort, config.host, () => {
          console.log(`
  HTTPS:     https://${config.host}:${config.httpsPort}/v1/chat/completions`);
        });
      } catch (err) {
        console.error(`
  ✗ Failed to start HTTPS server: ${err.message}
  Check that ${config.httpsKeyPath} and ${config.httpsCertPath} exist.
  You can generate self-signed certificates with:
    node scripts/gen-cert.js
  `);
      }
    }

    console.log(`
  Providers: ${providers} (default: ${config.providers.defaultProviderName})
  Default:   ${config.defaultModel}`);

    if (config.loomy) {
      console.log(`  Loomy:     ${config.loomy.baseURL} (credential: website cookie → Core session)`);
    } else {
      console.log("  Loomy:     off — run `node scripts/loomy-session.js` to enable 讯飞 Loomy");
    }
    console.log("");
  });
}

startServer();
