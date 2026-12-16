/**
 * Upstream error bodies come in four shapes and we want the real reason in all
 * of them:
 *
 *   { error: { message, type, code } }   OpenAI style (Loomy gateway)
 *   { error: "…" }
 *   { code, desc, data }                 Loomy native business API
 *   { message } / { msg }
 *
 * Falling back to the raw text keeps HTML/plain-text gateway pages readable.
 *
 * Kept free of config.js imports on purpose: this module is unit-testable
 * without booting a provider registry.
 */

export function parseUpstreamError(text, limit = 300) {
  if (!text) return null;
  try {
    const payload = JSON.parse(text);
    const candidate =
      payload?.error?.message ??
      payload?.error ??
      payload?.message ??
      payload?.msg ??
      payload?.desc;
    if (typeof candidate === "string" && candidate.trim()) {
      const code =
        payload?.error?.code ?? payload?.error?.type ?? payload?.code ?? null;
      return {
        message: candidate.trim().slice(0, limit),
        ...(code != null ? { code: String(code) } : {}),
      };
    }
  } catch { /* not JSON — flatten below */ }
  const flat = text.replace(/\s+/g, " ").trim();
  return flat ? { message: flat.slice(0, limit) } : null;
}
