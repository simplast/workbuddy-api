/**
 * Sanitize JSON Schema for CodeBuddy's Go parser.
 *
 * Upstream rejects `anyOf` / `oneOf` / `allOf`, `const`, `$schema`, and `$ref`.
 * Flatten combinators to the first branch and strip unsupported keywords.
 *
 * Mutates `schema` in place.
 */
export function sanitizeSchema(schema) {
  if (!schema || typeof schema !== "object") return;

  delete schema.$schema;

  // Flatten combinators: pick the first branch and merge its fields up.
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(schema[key]) && schema[key].length > 0) {
      const first = schema[key][0];
      delete schema[key];
      if (first && typeof first === "object") {
        for (const k of Object.keys(first)) {
          if (schema[k] == null) schema[k] = first[k];
        }
      }
    }
  }

  delete schema.const;

  // `$ref` alone leaves an empty object the Go parser may still reject —
  // replace with a minimal object schema when no type remains.
  if ("$ref" in schema) {
    delete schema.$ref;
    if (schema.type == null && !schema.properties) {
      schema.type = "object";
      schema.properties = schema.properties || {};
    }
  }

  if (schema.properties) {
    for (const v of Object.values(schema.properties)) sanitizeSchema(v);
  }

  if (schema.items) sanitizeSchema(schema.items);

  if (
    schema.additionalProperties &&
    typeof schema.additionalProperties === "object"
  ) {
    sanitizeSchema(schema.additionalProperties);
  }
}
