import { types as utilTypes } from "node:util";
import { createPullRequestExecutionBinding } from "../domain/pull-request-execution-binding.js";
import { createPullRequestReadIdentity } from "../domain/pull-request-read-facts.js";
import { normalizeStoredWorkflowEvent } from "../domain/workflow-events.js";

export function createBoundPullRequestContextReader({ readContext, verifyInput }) {
  if (typeof readContext !== "function" || typeof verifyInput !== "function") throw new TypeError("PR context reader dependencies are invalid");
  return Object.freeze({ async read(input, options) {
    options?.signal?.throwIfAborted();
    if (!input || typeof input !== "object" || Array.isArray(input) || utilTypes.isProxy(input) ||
        Object.getPrototypeOf(input) !== Object.prototype || Reflect.ownKeys(input).length !== 2 ||
        !["sourceBinding", "event"].every(key => {
          const descriptor = Object.getOwnPropertyDescriptor(input, key);
          return descriptor?.enumerable && "value" in descriptor;
        })) throw new TypeError("PR task context input is invalid");
    if (utilTypes.isProxy(input.event) || utilTypes.isProxy(input.sourceBinding)) throw new TypeError("PR task context input is invalid");
    const event = normalizeStoredWorkflowEvent(input.event);
    const executionBinding = createPullRequestExecutionBinding({ sourceBinding: input.sourceBinding, event });
    if (executionBinding.schemaVersion !== 2) throw new TypeError("PR task context requires an atomic Git target");
    const identity = createPullRequestReadIdentity({ executionBinding, event });
    const capturedInput = structuredClone({ sourceBinding: input.sourceBinding, event });
    await verifyInput(executionBinding);
    options?.signal?.throwIfAborted();
    const context = await readContext({ input: capturedInput, executionBinding }, options);
    options?.signal?.throwIfAborted();
    if (!context || typeof context !== "object" || Array.isArray(context) || utilTypes.isProxy(context) ||
        Object.getPrototypeOf(context) !== Object.prototype || Reflect.ownKeys(context).some(key => {
          const descriptor = Object.getOwnPropertyDescriptor(context, key);
          return typeof key !== "string" || !descriptor?.enumerable || !("value" in descriptor);
        }) || context.identityDigest !== identity.identityDigest) throw new TypeError("PR task context identity is stale");
    return context;
  } });
}
