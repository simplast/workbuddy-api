import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ProviderRegistry } from "../src/providers/registry.js";
import { Provider } from "../src/providers/base.js";
import {
  LoomyProvider,
  normalizeLoomyModel,
  summarizeCredit,
  buildIdentityHeaders,
} from "../src/providers/loomy.js";
import { normalizeOpenAIMessages } from "../src/lib/normalize.js";
import { maskSession } from "../src/lib/loomy-session.js";

// A trimmed copy of a real https://loomyad.xunfei.cn/api/v1/models row.
const glmRow = {
  reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
  default_reasoning_effort: "low",
  id: "GLM-5.3-Flash",
  name: "GLM 5.3 Flash",
  object: "model",
  type: "chat",
  protocol: "openai_chat",
  context_length: 1048576,
  max_output_tokens: 131072,
  capabilities: {
    reasoning: true,
    vision: true,
    function_calling: true,
    streaming: true,
    system_message: true,
    input_modalities: ["text", "image", "video"],
    output_modalities: ["text"],
  },
};

describe("normalizeLoomyModel", () => {
  it("maps gateway fields onto the proxy's model shape", () => {
    const m = normalizeLoomyModel(glmRow);
    assert.equal(m.id, "GLM-5.3-Flash");
    assert.equal(m.maxInputTokens, 1048576);
    assert.equal(m.maxOutputTokens, 131072);
    assert.equal(m.supportsImages, true);
    assert.equal(m.supportsToolCall, true);
    assert.equal(m.supportsReasoning, true);
    assert.deepEqual(m.supportedEfforts, ["none", "low", "medium", "high", "xhigh"]);
    assert.equal(m.defaultEffort, "low");
    assert.equal(m.offEffort, "none");
    assert.equal(m.canDisableThinking, true);
  });

  it("drops media generators that answer with images or video", () => {
    assert.equal(
      normalizeLoomyModel({
        id: "doubao-seedream-5.5",
        type: "image",
        protocol: "openai_chat",
        capabilities: { output_modalities: ["image"], input_modalities: ["text"] },
      }),
      null,
    );
    assert.equal(
      normalizeLoomyModel({
        id: "seedance-2-5",
        type: "chat",
        protocol: "openai_chat",
        capabilities: { output_modalities: ["video"], input_modalities: ["text"] },
      }),
      null,
    );
    assert.equal(normalizeLoomyModel({}), null);
  });
});

describe("LoomyProvider routing", () => {
  const build = () => {
    const loomy = new LoomyProvider({
      name: "loomy",
      baseURL: "https://loomyad.xunfei.cn/api/v1",
      apiKey: "",
    });
    loomy._catalog = { at: Date.now(), models: [normalizeLoomyModel(glmRow)] };
    return loomy;
  };

  it("resolves aliases case-insensitively and strips the loomy/ prefix", () => {
    const loomy = build();
    assert.equal(loomy.resolveModel("glm-5.3-flash"), "GLM-5.3-Flash");
    assert.equal(loomy.resolveModel("loomy/GLM-5.3-Flash"), "GLM-5.3-Flash");
    assert.equal(loomy.resolveModel("loomy/spark-x2.6"), "spark-x2.6");
  });

  it("claims prefixed ids even before the catalog is warm", () => {
    const loomy = new LoomyProvider({ name: "loomy", baseURL: "x", apiKey: "" });
    assert.equal(loomy.claimsModel("loomy/anything"), true);
    assert.equal(loomy.claimsModel("deep-model"), false);
    loomy._catalog = { at: Date.now(), models: [normalizeLoomyModel(glmRow)] };
    assert.equal(loomy.claimsModel("glm-5.3-flash"), true);
  });

  it("builds both auth headers plus desktop identity headers", () => {
    const headers = buildIdentityHeaders({ messages: [{ role: "user", content: "hi" }] });
    assert.match(headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    assert.equal(headers.ChatId, headers.ChatId.toLowerCase());
    assert.match(headers["X-Loomy-Device-ID"], /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/);
    assert.match(headers["X-Loomy-Client"], /^loomy-desktop\/\d+\.\d+\.\d+$/);

    // Same conversation → same ChatId; different conversation → different one.
    const again = buildIdentityHeaders({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(again.ChatId, headers.ChatId);
    const other = buildIdentityHeaders({ messages: [{ role: "user", content: "bye" }] });
    assert.notEqual(other.ChatId, headers.ChatId);
  });
});

describe("ProviderRegistry.resolveForModel", () => {
  const codebuddy = new Provider({ name: "codebuddy", baseURL: "https://a", models: ["glm-5.3-flash"] });
  const loomy = new LoomyProvider({ name: "loomy", baseURL: "https://b", apiKey: "" });
  loomy._catalog = { at: Date.now(), models: [normalizeLoomyModel(glmRow)] };
  const registry = new ProviderRegistry([codebuddy, loomy], "codebuddy");

  it("prefers a declared alias over a broader catalog claim", () => {
    // `glm-5.3-flash` is a CodeBuddy alias; Loomy's catalog also matches it
    // case-insensitively. The declared alias must win.
    assert.equal(registry.resolveForModel("glm-5.3-flash").name, "codebuddy");
  });

  it("routes the exact upstream id to Loomy, even when a lowercase alias collides", () => {
    // `GLM-5.3-Flash` is spelled exactly like the gateway catalog row, so it is
    // a tier-2 claim; `GLM-5.3-FLASH` is only a loose match of a CodeBuddy
    // alias and must fall back instead of silently switching upstream.
    assert.equal(registry.resolveForModel("GLM-5.3-Flash").name, "loomy");
    assert.equal(registry.resolveForModel("GLM-5.3-FLASH").name, "codebuddy");
  });

  it("falls through to the catalog claim and then to the default", () => {
    assert.equal(registry.resolveForModel("loomy/qwen3.8-flash").name, "loomy");
    assert.equal(registry.resolveForModel("deep-model").name, "codebuddy");
  });
});

describe("normalizeOpenAIMessages keepReasoningContent", () => {
  it("preserves reasoning_content for plain OpenAI upstreams", () => {
    const messages = [
      { role: "assistant", content: "x", reasoning_content: "thinking" },
    ];
    normalizeOpenAIMessages(messages, { keepReasoningContent: true });
    assert.equal(messages[0].reasoning_content, "thinking");
    assert.equal(messages[0].reasoning, undefined);
  });

  it("keeps the CodeBuddy rename as the default", () => {
    const messages = [
      { role: "assistant", content: "x", reasoning_content: "thinking" },
    ];
    normalizeOpenAIMessages(messages);
    assert.equal(messages[0].reasoning_content, undefined);
    assert.equal(messages[0].reasoning, "thinking");
  });
});

describe("maskSession", () => {
  it("never echoes a full credential", () => {
    assert.equal(maskSession("a1b2c3d4e5f60718293a4b5c6d7e8f9e"), "a1b2c3…8f9e");
    assert.equal(maskSession(""), "");
  });
});

describe("summarizeCredit", () => {
  // 2026-12-10 15:30 UTC+8 = 07:30Z — the gateway's cycle date is UTC+8.
  const now = Date.parse("2026-12-10T07:30:00Z");
  const row = (over) => ({
    ledgerId: "pl_x",
    modelName: "spark-x2.6-low",
    direction: "debit",
    description: "模型调用扣分",
    createdAt: 1796887665,
    pointsActual: 1,
    consumeSource: "daily",
    balanceBefore: 11310,
    balanceAfter: 11309,
    dailyCycleDate: "2026-12-10",
    ...over,
  });

  it("sums today's debits and passes the balance through", () => {
    const out = summarizeCredit(
      {
        balance: 6500,
        dailyBalance: 4807,
        availableBalance: 11307,
        total: 102,
        list: [
          row({ pointsActual: 7 }),
          row({ pointsActual: 1 }),
          row({ dailyCycleDate: "2026-12-09", pointsActual: 99 }),
          row({ direction: "credit", pointsActual: 1000 }),
        ],
      },
      { size: 20, activation: { activated: false }, now },
    );

    assert.equal(out.unit, "points");
    assert.equal(out.balance, 6500);
    assert.equal(out.availableBalance, 11307);
    assert.deepEqual(out.today, { date: "2026-12-10", points: 8, records: 2, complete: true });
    assert.equal(out.totalRecords, 102);
    assert.equal(out.activated, false);
    assert.equal(out.ledger.length, 4);
    assert.equal(out.ledger[0].model, "spark-x2.6-low");
    assert.equal(out.ledger[0].at, new Date(1796887665 * 1000).toISOString());
  });

  it("flags a truncated day (full page, all today)", () => {
    const list = Array.from({ length: 5 }, () => row({ pointsActual: 2 }));
    const out = summarizeCredit({ list }, { size: 5, now });
    assert.equal(out.today.points, 10);
    assert.equal(out.today.complete, false);
  });

  it("tolerates an empty / missing payload", () => {
    const out = summarizeCredit(null, { now });
    assert.deepEqual(out.today, { date: "2026-12-10", points: 0, records: 0, complete: true });
    assert.deepEqual(out.ledger, []);
    assert.equal(out.balance, null);
    assert.equal("activated" in out, false);
  });
});
