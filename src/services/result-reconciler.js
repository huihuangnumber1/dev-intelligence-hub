const MAX_BATCH = 100;

function boundMethod(value, method, name) {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    throw new TypeError(`${name} is invalid`);
  }
  let owner = value;
  while (owner !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, method);
    if (descriptor) {
      if (!("value" in descriptor) || typeof descriptor.value !== "function") {
        throw new TypeError(`${name} is invalid`);
      }
      return descriptor.value.bind(value);
    }
    owner = Object.getPrototypeOf(owner);
  }
  throw new TypeError(`${name} is invalid`);
}

export function bindPort(value, methods, name) {
  return Object.freeze(
    Object.fromEntries(
      methods.map((method) => [method, boundMethod(value, method, name)]),
    ),
  );
}

function cycleLimit(value = {}) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new TypeError("runCycle options are invalid");
  }
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => key !== "limit")) {
    throw new TypeError("runCycle options are invalid");
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, "limit");
  if (descriptor && (!descriptor.enumerable || !("value" in descriptor))) {
    throw new TypeError("runCycle options are invalid");
  }
  const limit = descriptor ? descriptor.value : 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH) {
    throw new TypeError(`limit must be between 1 and ${MAX_BATCH}`);
  }
  return limit;
}

// Read from the producer before taking the ledger writer. A failed write
// leaves the durable cursor in charge of replay.
export class ResultReconciler {
  #inFlight = null;

  constructor(ledger, name, read, apply) {
    this.summary = bindPort(ledger, ["getSummary"], "ledger").getSummary;
    this.read = read;
    this.apply = apply;
    this.name = name;
  }

  runCycle(options = {}) {
    if (this.#inFlight) return this.#inFlight;
    const limit = cycleLimit(options);
    const running = this.#run(limit).finally(() => { this.#inFlight = null; });
    this.#inFlight = running;
    return running;
  }

  async #run(limit) {
    const summary = await this.summary();
    const afterSequence = summary && Object.getOwnPropertyDescriptor(summary, this.name + "Cursor")?.value;
    if (!Number.isSafeInteger(afterSequence) || Object.is(afterSequence, -0) || afterSequence < 0) {
      throw new TypeError("ledger " + this.name + " checkpoint is invalid");
    }
    const batch = await this.read({ afterSequence, limit });
    return this.apply(batch, limit);
  }
}
