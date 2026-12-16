import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseUpstreamError } from "../src/lib/upstream-error.js";

describe("parseUpstreamError", () => {
  it("reads the OpenAI-style error object (Loomy gateway 503)", () => {
    // Captured live while the Loomy gateway had no backend for any model.
    const body = JSON.stringify({
      error: {
        message: "该模型服务暂时不可用，请切换其他模型试试",
        type: "no_provider_error",
        param: null,
        code: null,
      },
    });
    assert.deepEqual(parseUpstreamError(body), {
      message: "该模型服务暂时不可用，请切换其他模型试试",
      code: "no_provider_error",
    });
  });

  it("reads the Loomy native business shape (code/desc)", () => {
    const body = JSON.stringify({
      code: "100002",
      desc: "登录已失效，请重新登录",
      trace_id: "x",
      data: {},
    });
    assert.deepEqual(parseUpstreamError(body), {
      message: "登录已失效，请重新登录",
      code: "100002",
    });
  });

  it("reads a bare string error and plain message/msg fields", () => {
    assert.deepEqual(parseUpstreamError(JSON.stringify({ error: "boom" })), {
      message: "boom",
    });
    assert.deepEqual(parseUpstreamError(JSON.stringify({ message: "hi" })), {
      message: "hi",
    });
    assert.deepEqual(parseUpstreamError(JSON.stringify({ msg: "无效的用户" })), {
      message: "无效的用户",
    });
  });

  it("flattens non-JSON bodies (HTML error pages) and truncates", () => {
    assert.equal(parseUpstreamError("<html>\n  <body>502</body>\n</html>").message, "<html> <body>502</body> </html>");
    assert.equal(parseUpstreamError("x".repeat(1000), 10).message.length, 10);
  });

  it("returns null for an empty body", () => {
    assert.equal(parseUpstreamError(""), null);
    assert.equal(parseUpstreamError(undefined), null);
    assert.equal(parseUpstreamError("   "), null);
  });
});
