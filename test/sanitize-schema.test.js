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

  it("merges allOf branches instead of keeping only the first", () => {
    const schema = {
      allOf: [
        { type: "object", properties: { a: { type: "string" } } },
        { properties: { b: { type: "number" } }, required: ["a"] },
      ],
    };
    sanitizeSchema(schema);
    assert.equal("allOf" in schema, false);
    assert.equal(schema.type, "object");
    assert.deepEqual(Object.keys(schema.properties).sort(), ["a", "b"]);
    assert.deepEqual(schema.required, ["a"]);
  });

  it("unions same-type enum branches losslessly", () => {
    const oneOf = { oneOf: [{ const: "a" }, { const: "b" }, { enum: ["c"] }] };
    sanitizeSchema(oneOf);
    assert.deepEqual(oneOf.enum, ["a", "b", "c"]);
    assert.equal("oneOf" in oneOf, false);
    assert.equal("const" in oneOf, false);

    const typed = {
      anyOf: [
        { type: "string", enum: ["x"] },
        { type: "string", enum: ["y"] },
      ],
    };
    sanitizeSchema(typed);
    assert.equal(typed.type, "string");
    assert.deepEqual(typed.enum, ["x", "y"]);
  });

  it("keeps the first branch when a multi-type union cannot be represented", () => {
    const schema = { oneOf: [{ type: "string" }, { type: "number" }] };
    sanitizeSchema(schema);
    assert.equal(schema.type, "string");
    assert.equal("oneOf" in schema, false);
  });

  it("returns the schema so callers can chain", () => {
    const schema = { type: "object" };
    assert.equal(sanitizeSchema(schema), schema);
  });
});
