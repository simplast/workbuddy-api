/**
 * Sanitize JSON Schema for CodeBuddy's Go parser.
 *
 * Upstream rejects `anyOf` / `oneOf` / `allOf`, `const`, `$schema`, and `$ref`.
 * We flatten combinators in the least-lossy shape we can, and only fall back to
 * dropping information when nothing else is representable — announcing each
 * degradation once per process so a weird tool call can be traced back here.
 *
 * - `allOf`        → merged (its real semantics: every branch applies)
 * - `anyOf`/`oneOf`, 1 branch        → merged up
 * - `anyOf`/`oneOf`, n same-type enums → single `enum` (lossless)
 * - `anyOf`/`oneOf`, anything else   → first branch (+ warn)
 * - `$ref`         → dropped; an open object schema if nothing else survives
 *
 * Mutates `schema` in place and returns it.
 */

const _warned = new Set();

function warnOnce(message) {
  if (_warned.has(message)) return;
  _warned.add(message);
  console.warn(`[sanitize-schema] ${message}`);
}

function isObj(v) {
  return v && typeof v === "object" && !Array.isArray(v);
}

/** Merge one branch up into `target` (target wins on conflicts). */
function mergeInto(target, branch, { unionRequired = true } = {}) {
  for (const key of Object.keys(branch)) {
    if (key === "properties" && isObj(branch.properties)) {
      target.properties = {
        ...branch.properties,
        ...(isObj(target.properties) ? target.properties : {}),
      };
    } else if (key === "required" && Array.isArray(branch.required)) {
      const wanted = unionRequired ? branch.required : [];
      target.required = [
        ...new Set([...(Array.isArray(target.required) ? target.required : []), ...wanted]),
      ];
    } else if (target[key] == null) {
      target[key] = branch[key];
    }
  }
}

/**
 * Flatten a multi-branch union. Only the "all branches are literals of one
 * type" shape can be represented without loss (`enum`), so everything else
 * degrades to the first branch rather than inventing a shape upstream has
 * never been observed to accept (e.g. array-valued `type`).
 */
function flattenUnion(schema, branches, key) {
  const types = new Set();
  const enums = [];
  let literalsOnly = true;

  for (const b of branches) {
    if (!isObj(b)) {
      literalsOnly = false;
      continue;
    }
    if (typeof b.type === "string") types.add(b.type);
    else if (Array.isArray(b.type)) b.type.forEach((t) => types.add(t));

    if (Array.isArray(b.enum)) enums.push(...b.enum);
    else if ("const" in b) enums.push(b.const);
    else literalsOnly = false;
  }

  // Literal-only branches collapse to one `enum` (untyped branches are fine —
  // `{const: "a"}` is just as much a literal as `{type: "string", enum: ["a"]}`).
  if (literalsOnly && enums.length > 0 && types.size <= 1) {
    if (schema.type == null && types.size === 1) schema.type = [...types][0];
    if (schema.enum == null) schema.enum = [...new Set(enums)];
    return;
  }

  mergeInto(schema, branches[0], { unionRequired: false });
  warnOnce(
    `flattened multi-branch ${key} to its first branch — later branches dropped`,
  );
}

export function sanitizeSchema(schema) {
  if (!isObj(schema)) return schema;

  delete schema.$schema;

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const branches = schema.allOf;
    delete schema.allOf;
    for (const branch of branches) {
      if (isObj(branch)) mergeInto(schema, branch);
    }
  }

  for (const key of ["anyOf", "oneOf"]) {
    const branches = schema[key];
    if (!Array.isArray(branches) || branches.length === 0) continue;
    delete schema[key];
    const valid = branches.filter(isObj);
    if (valid.length === 1) mergeInto(schema, valid[0]);
    else if (valid.length > 1) flattenUnion(schema, valid, key);
  }

  delete schema.const;

  // `$ref` leaves the Go parser with nothing to validate against; keep the
  // request acceptable and let the model pass whatever it wants.
  if ("$ref" in schema) {
    delete schema.$ref;
    if (schema.type == null && !schema.properties) {
      schema.type = "object";
      schema.properties = {};
      warnOnce("replaced $ref with an open object schema — constraints lost");
    }
  }

  if (isObj(schema.properties)) {
    for (const v of Object.values(schema.properties)) sanitizeSchema(v);
  }

  if (schema.items) sanitizeSchema(schema.items);

  if (isObj(schema.additionalProperties)) {
    sanitizeSchema(schema.additionalProperties);
  }

  return schema;
}
