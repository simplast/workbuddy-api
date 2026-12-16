import { config } from "../config.js";
import crypto from "node:crypto";
import { fetchUpstream, providerFor } from "../lib/upstream.js";
import { parseUpstreamError } from "../lib/upstream-error.js";
import { logRequest } from "../lib/logger.js";
import { replaceSystemPrompt, filterContentMessages } from "../lib/prompt.js";
import { normalizeOpenAIMessages } from "../lib/normalize.js";
import { sanitizeSchema } from "../lib/sanitize-schema.js";
import {
  readSSEStream,
  aggregateSSEChunks,
  normalizeSSEObject,
} from "../lib/sse.js";
import {
  makeRequestId,
  dumpRequest,
  saveOpenAIStreamDebugLog,
  saveOpenAINonStreamDebugLog,
  CAPTURE_FULL_SSE_DEBUG,
  ENABLE_DEBUG_DUMPS,
} from "../lib/debug.js";

/**
 * POST /v1/chat/completions — OpenAI-compatible endpoint
 *
 * Sole upstream is CodeBuddy: prompt replacement, CLI headers, SSE field
 * normalization, and forced-stream aggregation for non-stream clients.
 */
export async function handleChatCompletions(req, res) {
  const startTime = Date.now();
  const reqModel = req.body.model || config.defaultModel;
  const wantStream = req.body.stream === true;

  const requestId = makeRequestId();

  return handleCodeBuddyRequest({
    req,
    res,
    reqModel,
    wantStream,
    startTime,
    requestId,
  });
}

// ─── CodeBuddy upstream — full adaptation stack ────────────────────────
async function handleCodeBuddyRequest({
  req,
  res,
  reqModel,
  wantStream,
  startTime,
  requestId,
}) {
  // Which upstream serves this model decides how much adaptation is applied.
  // CodeBuddy needs the full CLI-compat stack; Loomy (native OpenAI gateway)
  // needs almost none — stripping fields there would only lose fidelity.
  const provider = providerFor(reqModel);
  const isCodeBuddy = provider?.name === "codebuddy";

  // CodeBuddy backend is streaming-only; force stream + usage reporting
  // on the upstream request regardless of what the client asked for.
  const upstreamBody = {
    ...req.body,
    model: reqModel,
    stream: true,
    stream_options: { include_usage: true },
  };

  if (isCodeBuddy) {
    // CodeBuddy backend (Go) only accepts tool_choice as a plain string
    // ("auto"/"none"/"required"). Force "auto" for any non-string value.
    if (upstreamBody.tool_choice != null && typeof upstreamBody.tool_choice !== "string") {
      upstreamBody.tool_choice = "auto";
    }

    // CodeBuddy's Go JSON Schema parser doesn't support `anyOf`, `const`,
    // or `$schema` in tool function parameters. Strip these out.
    // Also reject empty parameters objects — fill with a minimal schema.
    if (upstreamBody.tools) {
      for (const tool of upstreamBody.tools) {
        if (tool?.function?.parameters) {
          sanitizeSchema(tool.function.parameters);
          if (!tool.function.parameters.properties && !tool.function.parameters.type) {
            tool.function.parameters = { type: "object", properties: {} };
          }
        }
      }
    }
  }

  // Message pre-processing: the generic part (assistant content array → string,
  // tool_call arguments object → JSON string) applies to every upstream; the
  // prompt rewrite / content filter / reasoning-field rename are CodeBuddy-only.
  if (upstreamBody.messages) {
    normalizeOpenAIMessages(upstreamBody.messages, {
      keepReasoningContent: !isCodeBuddy,
    });
    if (isCodeBuddy) {
      replaceSystemPrompt(upstreamBody.messages);
      upstreamBody.messages = filterContentMessages(upstreamBody.messages);
    }
  }

  // Thinking params are passed through untouched.
  // We deliberately do NOT inject reasoning_effort: the proxy stays a transparent
  // pipe, and the downstream picks effort from the levels we advertise in
  // /v1/models (supported_efforts), which mirror CodeBuddy's own config. Injecting
  // a default here would silently override a downstream that intentionally left
  // reasoning off. See docs/codebuddy-thinking-analysis.md for background.

  // Intercept standalone web_search: call CodeBuddy's search API directly
  // instead of routing to the LLM. Claude Code sends these as single-tool
  // requests and expects real search results back. The search endpoint belongs
  // to CodeBuddy, so other upstreams must not borrow it.
  if (isCodeBuddy) {
    const webSearchResult = await interceptWebSearch(upstreamBody);
    if (webSearchResult) {
      const model = upstreamBody.model;
      return res.json(makeFakeChatCompletion({
        id: "search-" + requestId,
        model,
        body: upstreamBody,
        content: webSearchResult,
      }));
    }
  }

  dumpRequest("openai-codebuddy", requestId, upstreamBody);

  // Per-request context for cache diagnostics: the conversation id we derived
  // and a fingerprint of the message prefix. When cache hit rates look wrong,
  // the logged hashes tell us whether consecutive requests actually shared
  // a stable prefix (same sysHash) and landed in the same cache bucket
  // (same convId) — separating "our routing is unstable" from "upstream
  // cache is flaky".
  // `provider` is set before the try so a diagnostics failure still leaves the
  // provider name in the request log (it decides which accounting unit applies).
  req.__reqCtx = { provider: provider?.name };
  try {
    const sys = upstreamBody.messages?.filter((m) => m.role === "system" || m.role === "developer") || [];
    // System prompts are text — safe to hash directly. Skip full JSON.stringify
    // of multimodal bodies (base64 images) for bodyHash.
    const sysHash = crypto
      .createHash("sha256")
      .update(cheapMessageFingerprint(sys))
      .digest("hex")
      .slice(0, 12);
    const msgCount = upstreamBody.messages?.length ?? 0;
    const bodyHash = crypto
      .createHash("sha256")
      .update(cheapMessageFingerprint(upstreamBody.messages ?? []))
      .digest("hex")
      .slice(0, 12);
    // Same derivation the provider uses for X-Conversation-ID, so the log
    // shows exactly which upstream cache bucket the request landed in.
    const convId = typeof provider?.getConversationId === "function"
      ? provider.getConversationId(upstreamBody)
      : undefined;
    Object.assign(req.__reqCtx, { convId, sysHash, bodyHash, msgCount });
  } catch { /* diagnostics only */ }

  // Abort upstream fetch + body when the client disconnects.
  const clientAc = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded) clientAc.abort();
  };
  res.on("close", onClientClose);

  try {
    const upstream = await fetchUpstream(upstreamBody, { signal: clientAc.signal });
    if (!upstream.ok) {
      const errText = await upstream.text();
      console.error(`[upstream ${upstream.status}] ${provider?.name || "?"}:`, errText);
      // Pass the upstream's own words through: a mute "Upstream error (503)"
      // makes an provider outage indistinguishable from a proxy bug, and the
      // real message ("该模型服务暂时不可用，请切换其他模型试试") is exactly the
      // actionable one.
      const detail = parseUpstreamError(errText);
      return res.status(upstream.status).json({
        error: {
          message: detail
            ? `Upstream error (${upstream.status}): ${detail.message}`
            : `Upstream error (${upstream.status})`,
          type: "upstream_error",
          provider: provider?.name,
          upstream_status: upstream.status,
          ...(detail?.code ? { upstream_code: detail.code } : {}),
        },
      });
    }

    if (wantStream) {
      await pipeCodeBuddyStream({
        res,
        upstream,
        upstreamBody,
        startTime,
        requestId,
        reqCtx: req.__reqCtx,
        clientSignal: clientAc.signal,
      });
    } else {
      await aggregateCodeBuddyNonStream({
        res,
        upstream,
        upstreamBody,
        startTime,
        requestId,
        reqCtx: req.__reqCtx,
        clientSignal: clientAc.signal,
      });
    }
  } catch (err) {
    if (clientAc.signal.aborted) return;
    console.error("[proxy error]", err?.message || err);
    if (!res.headersSent) {
      res.status(500).json({
        error: {
          message: err?.message || "Internal proxy error",
          type: "proxy_error",
        },
      });
    }
  } finally {
    res.off("close", onClientClose);
  }
}

/**
 * Fingerprint messages without serializing multimodal image payloads.
 * Text parts contribute a short prefix; image parts contribute type + size only.
 */
function cheapMessageFingerprint(messages) {
  const parts = [];
  for (const m of messages || []) {
    parts.push(m.role || "");
    const c = m.content;
    if (typeof c === "string") {
      parts.push("s", String(c.length), c.slice(0, 256));
    } else if (Array.isArray(c)) {
      for (const block of c) {
        if (!block || typeof block !== "object") {
          parts.push("?");
          continue;
        }
        if (block.type === "text" && typeof block.text === "string") {
          parts.push("t", String(block.text.length), block.text.slice(0, 128));
        } else if (block.type === "image_url") {
          const url = block.image_url?.url;
          parts.push("img", String(typeof url === "string" ? url.length : 0));
        } else {
          parts.push(block.type || "?");
        }
      }
    } else if (c == null) {
      parts.push("null");
    } else {
      parts.push("o", String(JSON.stringify(c).length));
    }
  }
  return parts.join("\0");
}

// ─── CodeBuddy streaming: SSE parsing + field normalization + pipe to client
async function pipeCodeBuddyStream({
  res,
  upstream,
  upstreamBody,
  startTime,
  requestId,
  reqCtx,
  clientSignal,
}) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let pipeBuf = "";
  let pipeLogLines = CAPTURE_FULL_SSE_DEBUG ? [] : null;
  let streamUsage = null;
  let streamModel = upstreamBody.model;
  let sentDone = false;
  let lastDataTime = Date.now();
  let clientAborted = false;
  let timedOut = false;

  // Full content aggregation only when debug dumps are on — otherwise we only
  // track usage / model / finish_reason for the request log.
  const debugAgg = ENABLE_DEBUG_DUMPS;
  let _fullContent = "";
  let _fullReasoning = "";
  let _toolCalls = [];
  let _finishReason = null;

  const cancelReader = () => {
    try {
      reader.cancel();
    } catch {}
  };

  const onAbort = () => {
    clientAborted = true;
    cancelReader();
  };
  clientSignal?.addEventListener("abort", onAbort, { once: true });
  // Also catch close that happens after headers (stream mid-flight).
  res.on("close", () => {
    if (res.writableEnded) return;
    clientAborted = true;
    cancelReader();
  });

  // Set when the client's socket buffer is full; the read loop then pauses
  // upstream instead of letting the response buffer grow without bound.
  let backpressure = false;

  function writeRaw(line) {
    if (res.writableEnded || res.destroyed) return;
    if (!res.write(line)) backpressure = true;
  }

  function waitForDrain() {
    if (!backpressure) return Promise.resolve();
    backpressure = false;
    return new Promise((resolve) => {
      const done = () => {
        res.off("drain", done);
        res.off("close", done);
        resolve();
      };
      res.once("drain", done);
      res.once("close", done);
    });
  }

  function writeDataEvent(dataStr) {
    const line = `data: ${dataStr}\n\n`;
    if (pipeLogLines) pipeLogLines.push(line);
    writeRaw(line);
  }

  /** Parse once → normalize → optional debug agg → stringify once. */
  function handleDataPayload(dataStr) {
    if (dataStr === "[DONE]") {
      sentDone = true;
      writeDataEvent("[DONE]");
      return;
    }
    try {
      const parsed = JSON.parse(dataStr);
      normalizeSSEObject(parsed);

      if (parsed.model) streamModel = parsed.model;
      if (parsed.usage) streamUsage = parsed.usage;
      const choice = parsed.choices?.[0];
      if (choice?.finish_reason) _finishReason = choice.finish_reason;

      if (debugAgg && choice) {
        const delta = choice.delta || {};
        if (delta.content) _fullContent += delta.content;
        if (delta.reasoning_content) _fullReasoning += delta.reasoning_content;
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? _toolCalls.length;
            if (!_toolCalls[idx])
              _toolCalls[idx] = {
                id: "",
                type: "function",
                function: { name: "", arguments: "" },
              };
            if (tc.id) _toolCalls[idx].id = tc.id;
            if (tc.function?.name && !_toolCalls[idx].function.name)
              _toolCalls[idx].function.name = tc.function.name;
            if (tc.function?.arguments)
              _toolCalls[idx].function.arguments += tc.function.arguments;
          }
        }
      }

      writeDataEvent(JSON.stringify(parsed));
    } catch {
      writeDataEvent(dataStr);
    }
  }

  const STREAM_TIMEOUT = 120_000;
  const watchdog = setInterval(() => {
    if (Date.now() - lastDataTime > STREAM_TIMEOUT) {
      console.error(`[stream timeout] no data for ${STREAM_TIMEOUT}ms`);
      timedOut = true;
      cancelReader();
      clearInterval(watchdog);
    }
  }, 10_000);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      lastDataTime = Date.now();
      const chunk = decoder.decode(value, { stream: true });

      pipeBuf += chunk;
      const pipeLines = pipeBuf.split("\n");
      pipeBuf = pipeLines.pop() || "";

      for (const line of pipeLines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        const dataMatch = trimmed.match(/^data:\s?(.*)$/);
        if (!dataMatch) {
          writeRaw(`${line}\n`);
          continue;
        }

        handleDataPayload(dataMatch[1]);
      }

      await waitForDrain();
      if (clientAborted) break;
    }

    if (pipeBuf.trim()) {
      const trimmed = pipeBuf.trim();
      const dataMatch = trimmed.match(/^data:\s?(.*)$/);
      if (dataMatch) {
        handleDataPayload(dataMatch[1]);
      } else {
        writeRaw(pipeBuf);
      }
    }
  } catch (e) {
    if (!timedOut && !clientAborted) {
      console.error("[stream pipe error]", e.message);
      const errChunk = { error: { message: e.message, type: "stream_error" } };
      writeRaw(`data: ${JSON.stringify(errChunk)}\n\n`);
    }
  } finally {
    clearInterval(watchdog);
    clientSignal?.removeEventListener("abort", onAbort);
  }

  if (timedOut) {
    const errChunk = { error: { message: "Stream timeout", type: "stream_error" } };
    writeRaw(`data: ${JSON.stringify(errChunk)}\n\n`);
  } else if (!sentDone && !clientAborted) {
    writeDataEvent("[DONE]");
  }
  if (!res.writableEnded && !res.destroyed) res.end();

  saveOpenAIStreamDebugLog(
    requestId,
    streamModel,
    _finishReason,
    _fullContent,
    _fullReasoning,
    _toolCalls,
    streamUsage,
    pipeLogLines,
  );
  logRequest({ model: streamModel, startTime, usage: streamUsage, ctx: reqCtx });
}

// ─── CodeBuddy non-streaming: aggregate SSE → single JSON response ─────
async function aggregateCodeBuddyNonStream({
  res,
  upstream,
  upstreamBody,
  startTime,
  requestId,
  reqCtx,
  clientSignal,
}) {
  const reader = upstream.body.getReader();
  const agg = aggregateSSEChunks();
  let streamError = null;

  await readSSEStream(reader, {
    onChunk: (parsed) => agg.handleChunk(parsed),
    onError: (err) => { streamError = err; },
    signal: clientSignal,
  });

  // Stream errored (timeout, disconnect, or other failure) — propagate to client
  if (streamError) {
    if (clientSignal?.aborted || streamError.message === "Client disconnected") {
      return;
    }
    console.error("[non-stream error]", streamError.message);
    return res.status(500).json({
      error: { message: streamError.message, type: "stream_error" },
    });
  }

  const {
    fullContent,
    fullReasoning,
    toolCalls,
    lastChunk,
    id,
    model,
    created,
  } = agg.getResult();

  const finishReason = lastChunk?.choices?.[0]?.finish_reason || "stop";
  const usage = lastChunk?.usage || {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
  };

  const message = { role: "assistant", content: fullContent || null };
  if (fullReasoning) message.reasoning_content = fullReasoning;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  res.json({
    id,
    object: "chat.completion",
    created: created || Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  });

  saveOpenAINonStreamDebugLog(
    requestId,
    id,
    model,
    finishReason,
    fullContent,
    fullReasoning,
    toolCalls,
    usage,
  );
  logRequest({ model, startTime, usage, ctx: reqCtx });
}

// ─── WebSearch interception ─────────────────────────────────────────────
// When Claude Code sends a standalone web_search request (single tool,
// user message starts with "Perform a web search"), intercept it and
// call CodeBuddy's search API directly instead of routing to the LLM.

const WEB_SEARCH_API_PATH = "/agenttool/v1/search";
const WEB_SEARCH_RE = /^Perform a web search for the query:\s*(.+?)\s*$/ms;

async function interceptWebSearch(body) {
  if (!body.tools || body.tools.length !== 1) return null;
  if (body.tools[0].function?.name !== "web_search") return null;

  const msgs = body.messages;
  if (!msgs || msgs.length === 0) return null;

  // Last user message should be the search instruction
  const lastUser = msgs.filter(m => m.role === "user").pop();
  if (!lastUser?.content || typeof lastUser.content !== "string") return null;

  const m = lastUser.content.match(WEB_SEARCH_RE);
  if (!m) return null;

  const query = m[1].trim();
  return doWebSearch(query);
}

async function doWebSearch(query) {
  try {
    const baseURL = config.baseURL;
    const apiKey = config.apiKey;
    const resp = await fetch(`${baseURL}${WEB_SEARCH_API_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        "X-User-Id": `anonymous_${(apiKey || "").slice(-8)}`,
        "X-IDE-Type": "CLI",
        "X-Product": "SaaS",
        Accept: "application/json",
      },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      console.error(`[websearch] API returned ${resp.status}`);
      return null;
    }

    const data = await resp.json();
    if (!data?.results || data.results.length === 0) return null;

    // Format results as text
    const lines = [`Web search results for query: "${query}"`, ""];
    data.results.forEach((r, i) => {
      lines.push(`${i + 1}. **${r.title}**`);
      if (r.snippet) lines.push(`   ${r.snippet}`);
      if (r.url) lines.push(`   URL: ${r.url}`);
      lines.push("");
    });
    return lines.join("\n");
  } catch (e) {
    console.error("[websearch] Error:", e.message);
    return null;
  }
}

// Build a synthetic non-streaming chat completion response (used when
// we intercept a request and return results without calling upstream).
function makeFakeChatCompletion({ id, model, body, content }) {
  const tokenCount = Math.ceil((content || "").length / 3);
  return {
    id: id || "intercepted-" + Date.now(),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model || body?.model || "unknown",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: content || "" },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: 0,
      completion_tokens: tokenCount,
      total_tokens: tokenCount,
    },
  };
}
