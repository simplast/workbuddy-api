import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deriveConversationId } from "../src/providers/codebuddy.js";

describe("deriveConversationId", () => {
  it("is stable for the same system + first user messages", () => {
    const body = {
      messages: [
        { role: "system", content: "you are helpful" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "again" },
      ],
    };
    const a = deriveConversationId(body);
    const b = deriveConversationId({
      messages: [
        ...body.messages,
        { role: "assistant", content: "more" },
        { role: "user", content: "tail grows" },
      ],
    });
    assert.equal(a, b);
    assert.match(a, /^[0-9a-f-]{36}$/);
  });

  it("changes when the system prompt changes", () => {
    const a = deriveConversationId({
      messages: [
        { role: "system", content: "A" },
        { role: "user", content: "hi" },
      ],
    });
    const b = deriveConversationId({
      messages: [
        { role: "system", content: "B" },
        { role: "user", content: "hi" },
      ],
    });
    assert.notEqual(a, b);
  });

  it("uses first user message when there is no system prompt", () => {
    const a = deriveConversationId({
      messages: [{ role: "user", content: "solo" }],
    });
    const b = deriveConversationId({
      messages: [
        { role: "user", content: "solo" },
        { role: "assistant", content: "ok" },
      ],
    });
    assert.equal(a, b);
  });

  it("hashes text from multimodal content arrays, ignoring image payloads", () => {
    const a = deriveConversationId({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
          ],
        },
      ],
    });
    const b = deriveConversationId({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image_url", image_url: { url: "data:image/png;base64,BBB" } },
          ],
        },
      ],
    });
    // contentToText only joins text parts — image URL differences must not
    // split the conversation bucket.
    assert.equal(a, b);
  });
});
