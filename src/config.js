import "dotenv/config";
import { CodeBuddyProvider } from "./providers/codebuddy.js";
import { LoomyProvider } from "./providers/loomy.js";
import { ProviderRegistry } from "./providers/registry.js";

/**
 * Provider configuration.
 *
 * CodeBuddy is the default upstream — an OpenAI-protocol provider with CLI
 * request-header fingerprinting and prompt replacement. Loomy (讯飞) is an
 * optional second upstream: a native OpenAI-compatible gateway whose 32-hex
 * Core session is minted from the website cookie (see lib/loomy-session.js).
 * It stays off unless a cookie or a session file is present.
 */
const providers = [];

// ─── codebuddy (default upstream) ─────────────────────────────────────
if (process.env.CODEBUDDY_API_KEY) {
  const aliases = (
    process.env.CODEBUDDY_MODELS ||
    process.env.DEFAULT_MODEL ||
    "default"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const modelMap = Object.fromEntries(
    aliases.map((a) => [a, process.env.CODEBUDDY_TARGET_MODEL || a]),
  );
  providers.push(
    new CodeBuddyProvider({
      name: "codebuddy",
      baseURL: process.env.CODEBUDDY_BASE_URL || "https://www.codebuddy.ai",
      apiKey: process.env.CODEBUDDY_API_KEY,
      models: aliases,
      modelMap,
    }),
  );
}

// ─── loomy (optional second upstream: 讯飞 Core 网关) ─────────────────
// Enabled by `node scripts/loomy-session.js` (writes a session file) or by
// LOOMY_WEB_COOKIE / LOOMY_WEB_SESSION. Model aliases come from the upstream
// catalog, so nothing needs to be listed here.
let loomyProvider = null;
if (LoomyProvider.isConfigured()) {
  loomyProvider = new LoomyProvider({
    name: "loomy",
    baseURL: process.env.LOOMY_MODEL_BASE_URL || "https://loomyad.xunfei.cn/api/v1",
    apiKey: "", // dynamic: minted per request from the website cookie
    models: [],
    modelMap: {},
  });
  providers.push(loomyProvider);
  // Walk the catalog once so `claimsModel()` knows the ids on the first request.
  loomyProvider.warmCatalog();
}

if (providers.length === 0) {
  console.error(
    "\n  ⚠  No provider configured!\n" +
      "  Set CODEBUDDY_API_KEY in .env (or run `node scripts/loomy-session.js`\n" +
      "  for the Loomy/讯飞 upstream), then start again.\n" +
      "  See .env.example for the full list of supported env vars.\n",
  );
  process.exit(1);
}

// CodeBuddy stays the default whenever it is registered; a Loomy-only setup
// (no CODEBUDDY_API_KEY) falls back to the first registered provider.
const defaultProviderName = providers.some((p) => p.name === "codebuddy")
  ? "codebuddy"
  : providers[0].name;

export const providerRegistry = new ProviderRegistry(
  providers,
  defaultProviderName,
);

export const config = {
  // Local proxy server
  port: parseInt(process.env.PORT || "3456", 10),
  host: process.env.HOST || "127.0.0.1",

  // HTTPS configuration
  httpsEnabled: process.env.HTTPS_ENABLED === "1",
  httpsPort: parseInt(process.env.HTTPS_PORT || "3457", 10),
  httpsKeyPath: process.env.HTTPS_KEY_PATH || "certs/localhost.key",
  httpsCertPath: process.env.HTTPS_CERT_PATH || "certs/localhost.crt",

  // Defaults used when the request omits a model
  defaultModel: process.env.DEFAULT_MODEL || "default",
  // Only used by the CodeBuddy-specific web_search interception.
  apiKey: process.env.CODEBUDDY_API_KEY || "",
  baseURL:
    providers.find((p) => p.name === "codebuddy")?.baseURL ||
    "https://www.codebuddy.ai",

  // Provider registry — the source of truth for upstream routing
  providers: providerRegistry,

  // Loomy is optional; null when no cookie/session is configured.
  loomy: loomyProvider,
};
