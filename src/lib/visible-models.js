/**
 * 裁剪 GET /v1/models 与 GET /v1/models/pi-catalog 暴露的模型清单。
 *
 * MODELS_VISIBLE 为逗号分隔的模型 id 模式（大小写不敏感，支持 * 通配），匹配的是
 * 列表里展示的 listedId：CodeBuddy 是裸 id（`glm-5.4`），Loomy 带前缀
 * （`loomy/auto`）。
 *
 * 未设置（或全是空项）时原样返回，行为与之前一致。只影响「列出来的」：POST
 * /v1/chat/completions 仍按既有路由规则接受隐藏模型的请求。
 */
const PATTERNS = (process.env.MODELS_VISIBLE || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

const MATCHERS = PATTERNS.map(globToRegExp);

export function filterVisibleModels(models) {
  if (MATCHERS.length === 0) return models;
  return models.filter((m) => MATCHERS.some((re) => re.test(m.listedId)));
}
