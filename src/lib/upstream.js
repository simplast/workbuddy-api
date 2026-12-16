/**
 * Upstream request dispatcher.
 *
 * Resolves the provider for the request's model and delegates URL,
 * headers, body rewrites, and rate-limiting to it. CodeBuddy's CLI
 * fingerprint headers are applied at the provider layer.
 */
import { providerRegistry } from "../config.js";

/** Default budget for upstream response headers.
 *
 * Per-provider overrides live on the provider (`connectTimeoutMs()`): CodeBuddy
 * answers in seconds, Loomy's gateway is a queue that has been measured at
 * 70–120s+ when busy — one budget for both would either fail Loomy far too
 * early or hide a dead CodeBuddy for minutes.
 */
const CONNECT_TIMEOUT_MS = Number(process.env.UPSTREAM_CONNECT_TIMEOUT_MS || 60_000);

/** AbortSignal.any polyfill for Node 18. */
function anySignal(signals) {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const ac = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      ac.abort(s.reason);
      return ac.signal;
    }
    s.addEventListener("abort", () => ac.abort(s.reason), { once: true });
  }
  return ac.signal;
}

/**
 * Find the provider that should serve a given model alias.
 * @param {string} model
 */
export function providerFor(model) {
  return providerRegistry.resolveForModel(model);
}

/**
 * Fetch from upstream.
 *
 * @param {object} body - the request body (in OpenAI format)
 * @param {{ signal?: AbortSignal }} [opts] - optional client abort signal
 * @returns {Promise<Response>}
 */
export async function fetchUpstream(body, { signal } = {}) {
  const provider = providerFor(body.model);

  // Provider-defined async preflight (e.g. acquire rate-limit token)
  await provider.preRequestAsync(body);

  // Provider-defined body rewrites (model name alias, field cleanup, etc.)
  const finalBody = provider.preRequest(body);

  // Connect timeout covers DNS + TLS + waiting for response headers only.
  // Once headers arrive we clear it so long SSE bodies are not aborted.
  const connectBudget = Math.max(
    1_000,
    Number(provider.connectTimeoutMs?.() ?? CONNECT_TIMEOUT_MS) || CONNECT_TIMEOUT_MS,
  );
  const connectAc = new AbortController();
  const timer = setTimeout(() => connectAc.abort(), connectBudget);
  const fetchSignal = signal
    ? anySignal([connectAc.signal, signal])
    : connectAc.signal;

  let response;
  try {
    // `await` also accepts the sync base-class headers: providers that mint a
    // credential (Loomy) need this hook to be async.
    const headers = await provider.buildHeaders(finalBody);
    response = await fetch(provider.resolveURL(), {
      method: "POST",
      headers,
      body: JSON.stringify(finalBody),
      signal: fetchSignal,
    });
  } catch (err) {
    if (connectAc.signal.aborted && !signal?.aborted) {
      // Say *which* upstream went quiet: with two providers a bare "connect
      // timeout" leaves the reader guessing whether it was CodeBuddy or Loomy.
      throw new Error(
        `Upstream connect timeout (${connectBudget}ms) — ${provider.name} ` +
          `(${upstreamHost(provider)}) sent no response headers yet; it may be ` +
          `queueing, rate-limited, or down. Loomy's gateway can take 70–120s when ` +
          `busy: retry, or raise ${
            provider.name === "loomy" ? "LOOMY_CONNECT_TIMEOUT_MS" : "UPSTREAM_CONNECT_TIMEOUT_MS"
          }.`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  // Provider-defined post-response hooks (rate-limit feedback, circuit breaker,
  // credential invalidation on 401, ...)
  if (response.status === 429) {
    provider.on429();
  } else if (response.ok) {
    provider.onSuccess();
  } else {
    provider.postResponse(response);
  }

  return response;
}

/**
 * Build the upstream URL for a model (used by /health for diagnostics).
 */
export function upstreamURLFor(model) {
  return providerFor(model).resolveURL();
}

/** Host of a provider's upstream, for error messages (never the full path/query). */
function upstreamHost(provider) {
  try {
    return new URL(provider.resolveURL()).host;
  } catch {
    return provider.baseURL || "upstream";
  }
}
