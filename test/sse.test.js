import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeSSEData,
  normalizeSSEObject,
  aggregateSSEChunks,
} from "../src/lib/sse.js";

describe("normalizeSSEObject / normalizeSSEData", () => {
  it("strips empty vendor fields and preserves real content", () => {
    const raw = JSON.stringify({
      choices: [
        {
          delta: {
            content: "hi",
            reasoning_content: "",
            refusal: "",
            tool_calls: [],
            extra_fields: null,
            function_call: { name: "", arguments: "" },
          },
          finish_reason: "",
        },
      ],
    });
    const out = JSON.parse(normalizeSSEData(raw));
    const delta = out.choices[0].delta;
    assert.equal(delta.content, "hi");
    assert.equal("reasoning_content" in delta, false);
    assert.equal("refusal" in delta, false);
    assert.equal("tool_calls" in delta, false);
    assert.equal("extra_fields" in delta, false);
    assert.equal("function_call" in delta, false);
    assert.equal(out.choices[0].finish_reason, null);
  });

  it("keeps non-empty reasoning_content", () => {
    const obj = {
      choices: [{ delta: { reasoning_content: "think" }, finish_reason: null }],
    };
    normalizeSSEObject(obj);
    assert.equal(obj.choices[0].delta.reasoning_content, "think");
  });

  it("passes through non-JSON data", () => {
    assert.equal(normalizeSSEData("not-json"), "not-json");
  });
});

describe("aggregateSSEChunks", () => {
  it("aggregates content, reasoning, tool_calls, and usage", () => {
    const agg = aggregateSSEChunks();
    agg.handleChunk({
      id: "c1",
      model: "m",
      created: 1,
      choices: [{ delta: { content: "a", reasoning_content: "r" } }],
    });
    agg.handleChunk({
      choices: [
        {
          delta: {
            content: "b",
            tool_calls: [
              {
                index: 0,
                id: "tc1",
                function: { name: "fn", arguments: "{" },
              },
            ],
          },
        },
      ],
    });
    agg.handleChunk({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, function: { arguments: "}" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    });

    const r = agg.getResult();
    assert.equal(r.fullContent, "ab");
    assert.equal(r.fullReasoning, "r");
    assert.equal(r.toolCalls[0].id, "tc1");
    assert.equal(r.toolCalls[0].function.name, "fn");
    assert.equal(r.toolCalls[0].function.arguments, "{}");
    assert.equal(r.usage.total_tokens, 3);
    assert.equal(r.model, "m");
  });
});
