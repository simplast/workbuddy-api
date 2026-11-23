/**
 * Upstream request dispatcher.
 *
 * Resolves the provider for the request's model and delegates URL,
 * headers, body rewrites, and rate-limiting to it. CodeBuddy's CLI
 * fingerprint headers are applied at the provider layer.
 */
import { providerRegistry } from "../config.js";

/** How long to wait for upstream response headers before aborting. */
const CONNECT_TIMEOUT_MS = 60_000;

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
  const connectAc = new AbortController();
  const timer = setTimeout(() => connectAc.abort(), CONNECT_TIMEOUT_MS);
  const fetchSignal = signal
    ? anySignal([connectAc.signal, signal])
    : connectAc.signal;

  let response;
  try {
    response = await fetch(provider.resolveURL(), {
      method: "POST",
      headers: provider.buildHeaders(finalBody),
      body: JSON.stringify(finalBody),
      signal: fetchSignal,
    });
  } catch (err) {
    if (connectAc.signal.aborted && !signal?.aborted) {
      throw new Error(`Upstream connect timeout (${CONNECT_TIMEOUT_MS}ms)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  // Provider-defined post-response hooks (rate-limit feedback, circuit breaker, ...)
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
