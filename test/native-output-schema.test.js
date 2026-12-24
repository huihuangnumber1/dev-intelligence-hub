import assert from "node:assert/strict";
import test from "node:test";
import { nativeOutputPlan } from "../src/lib/native-output-schema.js";
import { MODEL_WORK_DECISION_JSON_SCHEMA, modelWorkDecisionSchema } from "../src/domain/structured-brain-contract.js";
import { CODE_ACTION_DECISION_JSON_SCHEMA } from "../src/domain/structured-code-action-contract.js";

const object = properties => ({ type: "object", additionalProperties: false, properties, required: Object.keys(properties) });

for (const [name, original] of Object.entries({ work: MODEL_WORK_DECISION_JSON_SCHEMA, code: CODE_ACTION_DECISION_JSON_SCHEMA })) {
  test(`native ${name} decisions constrain the business object rather than an encoded string`, () => {
    const before = JSON.stringify(original);
    const plan = nativeOutputPlan(original);
    assert.equal(plan.responseFormat, "business-json");
    assert.equal(plan.schema.type, "object");
    assert.equal(plan.schema.properties.schemaVersion.const, 1);
    const visit = node => {
      assert.equal(Object.hasOwn(node, "oneOf"), false);
      if (node.type === "object") {
        assert.equal(node.additionalProperties, false);
        assert.deepEqual(node.required, Object.keys(node.properties));
      }
      Object.values(node.properties ?? {}).forEach(visit);
      (node.anyOf ?? []).forEach(visit);
      if (node.items) visit(node.items);
    };
    visit(plan.schema);
    assert.equal(JSON.stringify(original), before);
  });
}

test("optional fields retain both omission and presence without inventing null values", () => {
  const nested = object({ id: { type: "string", const: "bound-root" }, note: { type: "string" }, count: { type: "integer" } });
  nested.required = ["id"];
  const plan = nativeOutputPlan(object({ value: nested }));
  assert.equal(plan.responseFormat, "business-json");
  assert.deepEqual(plan.schema.properties.value.anyOf.map(x => x.required), [
    ["id"], ["id", "note"], ["id", "count"], ["id", "note", "count"],
  ]);
  assert(plan.schema.properties.value.anyOf.every(x => x.properties.id.const === "bound-root"));
});

test("native projection retains current root bindings and the cancellation allowlist", () => {
  const original = modelWorkDecisionSchema({ requirements: {
    roleId: "orchestrator", graph: { revision: 31 },
    currentTask: { taskId: "owner-root", revision: 7, parentTaskId: null, responsibility: { type: "role", id: "orchestrator" } },
    coordination: { rootTaskId: "owner-root", goalControl: { owner: "local-owner", rootTaskId: "owner-root", cancellableTaskIds: ["child-one"] } },
  } });
  const plan = nativeOutputPlan(original);
  assert.equal(plan.responseFormat, "business-json");
  const actions = plan.schema.properties.intent.anyOf.find(x => x.properties?.type?.const === "orchestrate").properties.action.anyOf;
  const decomposition = actions.find(x => x.properties?.type?.const === "decompose");
  assert.deepEqual(["sourceTaskId", "sourceTaskRevision", "expectedGraphRevision"].map(key => decomposition.properties[key].const),
    ["owner-root", 7, 31]);
  assert.deepEqual(actions.find(x => x.properties?.type?.const === "cancel").properties.sourceTaskId.enum, ["child-one"]);
});

for (const [label, schema] of Object.entries({
  unbounded: { type: "object" },
  unboundedArray: object({ value: { type: "array", items: { type: "string" } } }),
  rootOptional: { ...object({ value: { type: "string" } }), required: [] },
  reference: object({ value: { $ref: "#/$defs/value" } }),
  unknownKeyword: object({ value: { type: "string", contentSchema: {} } }),
  unknownFormat: object({ value: { type: "string", format: "host-custom-format" } }),
  enumBudget: object({ value: { type: "string", enum: Array.from({ length: 1001 }, (_, i) => String(i)) } }),
  enumStringBudget: object({ value: { type: "string", enum: Array.from({ length: 251 }, (_, i) => `${i}-${"x".repeat(70)}`) } }),
})) test(`unsupported ${label} keeps the existing single-attempt envelope transport`, () => {
  const plan = nativeOutputPlan(schema);
  assert.equal(plan.responseFormat, "json-string-envelope");
  assert.deepEqual(plan.schema.required, ["result"]);
  assert.equal(plan.schema.properties.result.type, "string");
});

test("nested optional expansion is bounded before serialization", () => {
  let nested = object({ value: { type: "string" } });
  for (let depth = 0; depth < 7; depth++) {
    nested = { ...object({ child: nested, a: { type: "string" }, b: { type: "string" }, c: { type: "string" }, d: { type: "string" } }),
      required: ["child"] };
  }
  assert.equal(nativeOutputPlan(object({ nested })).responseFormat, "json-string-envelope");
});
