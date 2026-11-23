import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sanitizeSchema } from "../src/lib/sanitize-schema.js";

describe("sanitizeSchema", () => {
  it("flattens top-level anyOf to the first branch", () => {
    const schema = {
      anyOf: [{ type: "string", enum: ["a", "b"] }, { type: "null" }],
      $schema: "http://json-schema.org/draft-07/schema#",
    };
    sanitizeSchema(schema);
    assert.equal(schema.type, "string");
    assert.deepEqual(schema.enum, ["a", "b"]);
    assert.equal("anyOf" in schema, false);
    assert.equal("$schema" in schema, false);
  });

  it("flattens oneOf and allOf the same way", () => {
    const one = { oneOf: [{ type: "number" }, { type: "string" }] };
    sanitizeSchema(one);
    assert.equal(one.type, "number");
    assert.equal("oneOf" in one, false);

    const all = { allOf: [{ type: "object", properties: { x: { type: "string" } } }] };
    sanitizeSchema(all);
    assert.equal(all.type, "object");
    assert.ok(all.properties.x);
  });

  it("strips const and recurses into properties / items", () => {
    const schema = {
      type: "object",
      properties: {
        name: { const: "fixed", type: "string" },
        tags: {
          type: "array",
          items: { anyOf: [{ type: "string" }, { type: "number" }] },
        },
      },
    };
    sanitizeSchema(schema);
    assert.equal("const" in schema.properties.name, false);
    assert.equal(schema.properties.tags.items.type, "string");
    assert.equal("anyOf" in schema.properties.tags.items, false);
  });

  it("replaces bare $ref with a minimal object schema", () => {
    const schema = { $ref: "#/definitions/Foo" };
    sanitizeSchema(schema);
    assert.equal("$ref" in schema, false);
    assert.equal(schema.type, "object");
    assert.deepEqual(schema.properties, {});
  });
});
