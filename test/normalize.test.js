import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeOpenAIMessages } from "../src/lib/normalize.js";

describe("normalizeOpenAIMessages", () => {
  it("joins assistant content arrays into a string", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "hello " },
          { type: "text", text: "world" },
        ],
      },
    ];
    normalizeOpenAIMessages(messages);
    assert.equal(messages[0].content, "hello world");
  });

  it("stringifies tool_calls function.arguments objects", () => {
    const messages = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "1",
            type: "function",
            function: { name: "f", arguments: { a: 1 } },
          },
        ],
      },
    ];
    normalizeOpenAIMessages(messages);
    assert.equal(messages[0].tool_calls[0].function.arguments, '{"a":1}');
  });

  it("renames reasoning_content → reasoning and drops the old field", () => {
    const messages = [
      {
        role: "assistant",
        content: "ok",
        reasoning_content: "thinking hard",
      },
    ];
    normalizeOpenAIMessages(messages);
    assert.equal(messages[0].reasoning, "thinking hard");
    assert.equal("reasoning_content" in messages[0], false);
  });

  it("keeps existing reasoning and still drops reasoning_content", () => {
    const messages = [
      {
        role: "assistant",
        content: "ok",
        reasoning: "kept",
        reasoning_content: "ignored",
      },
    ];
    normalizeOpenAIMessages(messages);
    assert.equal(messages[0].reasoning, "kept");
    assert.equal("reasoning_content" in messages[0], false);
  });

  it("drops empty reasoning_content without creating reasoning", () => {
    const messages = [
      { role: "assistant", content: "ok", reasoning_content: "" },
    ];
    normalizeOpenAIMessages(messages);
    assert.equal("reasoning" in messages[0], false);
    assert.equal("reasoning_content" in messages[0], false);
  });

  it("leaves user multimodal content arrays alone", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "see" },
          { type: "image_url", image_url: { url: "data:..." } },
        ],
      },
    ];
    normalizeOpenAIMessages(messages);
    assert.equal(Array.isArray(messages[0].content), true);
    assert.equal(messages[0].content.length, 2);
  });
});
