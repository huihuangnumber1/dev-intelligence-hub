// Decoder constraints are a transport aid. The original business schema and
// host authorization remain authoritative, including constraints omitted here.
const LEGACY_SCHEMA = Object.freeze({ type: "object", additionalProperties: false,
  required: ["result"], properties: { result: { type: "string" } } });
const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const ANNOTATIONS = ["description", "title"];
const CONSTRAINTS = ["const", "enum"];
const TYPED_CONSTRAINTS = { string: ["pattern", "format"], number: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"],
  integer: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"], array: ["minItems", "maxItems"] };
const FORMATS = new Set(["date-time", "time", "date", "duration", "email", "hostname", "ipv4", "ipv6", "uuid"]);
const UNSUPPORTED = ["$ref", "$id", "$defs", "definitions", "$anchor", "patternProperties",
  "unevaluatedProperties", "prefixItems", "contains", "dependentSchemas", "dependentRequired", "if", "then", "else"];
const KNOWN = new Set(["type", "properties", "required", "additionalProperties", "items", "oneOf", "anyOf",
  "not", "uniqueItems", "minLength", "maxLength", ...ANNOTATIONS, ...CONSTRAINTS, ...Object.values(TYPED_CONSTRAINTS).flat()]);

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

export function nativeOutputPlan(businessSchema) {
  let nodes = 0;
  let properties = 0;
  const project = (source, depth = 1) => {
    if (!record(source) || depth > 10 || ++nodes > 2_000 || UNSUPPORTED.some(key => Object.hasOwn(source, key)) ||
      Object.keys(source).some(key => !KNOWN.has(key))) throw new Error();
    // Composition alongside an explicit shape adds business constraints. Keep
    // that shape here; the unchanged domain parser checks the composition.
    if (source.type === undefined && (source.oneOf || source.anyOf)) {
      const branches = source.oneOf ?? source.anyOf;
      if (!Array.isArray(branches) || branches.length === 0) throw new Error();
      return { anyOf: branches.map(branch => project(branch, depth)) };
    }
    const type = source.type;
    if (!TYPES.has(type)) throw new Error();
    if (source.enum !== undefined && (!Array.isArray(source.enum) || source.enum.length === 0 ||
      source.enum.some(value => value !== null && typeof value === "object"))) throw new Error();
    const output = { type };
    if (type === "string" && source.format !== undefined && !FORMATS.has(source.format)) throw new Error();
    for (const key of [...ANNOTATIONS, ...CONSTRAINTS, ...(TYPED_CONSTRAINTS[type] ?? [])]) {
      if (Object.hasOwn(source, key)) output[key] = structuredClone(source[key]);
    }
    if (type === "object") {
      if (source.additionalProperties !== false || !record(source.properties) || !Array.isArray(source.required)) throw new Error();
      const names = Object.keys(source.properties);
      if (source.required.some(name => !names.includes(name))) throw new Error();
      const required = new Set(source.required);
      const optional = names.filter(name => !required.has(name));
      if (optional.length > 4) throw new Error();
      const children = Object.fromEntries(names.map(name => [name, project(source.properties[name], depth + 1)]));
      const variants = [];
      for (let mask = 0; mask < 2 ** optional.length; mask++) {
        const selected = names.filter(name => required.has(name) || (mask & (1 << optional.indexOf(name))) !== 0);
        properties += selected.length;
        if (properties > 5_000) throw new Error();
        variants.push({ ...output, additionalProperties: false, required: selected,
          properties: Object.fromEntries(selected.map(name => [name, children[name]])) });
      }
      return variants.length === 1 ? variants[0] : { anyOf: variants };
    }
    if (type === "array") {
      if (!Number.isSafeInteger(source.maxItems) || source.maxItems < 0) throw new Error();
      output.items = project(source.items, depth + 1);
    }
    return output;
  };
  try {
    const schema = project(businessSchema);
    // Native strict structured output requires an object at the root. Root
    // optional variants and arbitrary/ref-based schemas retain the old path.
    if (schema.type !== "object") throw new Error();
    // Count the serialized expansion, including children reused by optional
    // variants, rather than only the source traversal.
    let expandedProperties = 0;
    let enumValues = 0;
    let expandedNodes = 0;
    let expandedCharacters = 0;
    const measure = (node, depth = 1) => {
      if (depth > 10 || ++expandedNodes > 10_000) throw new Error();
      expandedProperties += Object.keys(node.properties ?? {}).length;
      enumValues += node.enum?.length ?? 0;
      if (node.enum?.length > 250 && node.enum.reduce((sum, value) => sum + (typeof value === "string" ? value.length : 0), 0) > 15_000) throw new Error();
      const { properties: nestedProperties, anyOf: branches, items, ...own } = node;
      expandedCharacters += JSON.stringify(own).length + 8 +
        Object.keys(nestedProperties ?? {}).reduce((sum, key) => sum + JSON.stringify(key).length + 3, 0);
      if (expandedProperties > 5_000 || enumValues > 1_000 || expandedCharacters > 100_000) throw new Error();
      for (const child of Object.values(node.properties ?? {})) measure(child, depth + 1);
      for (const child of node.anyOf ?? []) measure(child, depth);
      if (node.items) measure(node.items, depth + 1);
    };
    measure(schema);
    if (JSON.stringify(schema).length > 120_000) throw new Error();
    return freeze({ responseFormat: "business-json", schema });
  } catch {
    return freeze({ responseFormat: "json-string-envelope", schema: structuredClone(LEGACY_SCHEMA) });
  }
}
