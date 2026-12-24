import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import vm from "node:vm";
import test from "node:test";
import { readLanDashboard } from "../src/services/lan-dashboard-read.js";
import { createLanTaskBoard } from "../src/services/lan-task-board.js";
import { createDashboardServer } from "../src/server.js";

const enabled = { enabled: true, host: "10.10.0.1", allow: ["10.10.0.2", "10.10.0.3"] };
function fixture() {
  let saved;
  let writeFailure = false;
  const listeners = [];
  const store = {
    async read(_key, fallback) { return structuredClone(saved ?? fallback); },
    async write(_key, value) {
      if (writeFailure) throw new Error("disk unavailable");
      saved = structuredClone(value);
    },
  };
  function createServerFn(handler) {
    const server = new EventEmitter();
    Object.assign(server, { handler, closed: false,
      listen({ host }, callback) {
        queueMicrotask(() => host === "10.0.0.99"
          ? server.emit("error", new Error("address unavailable")) : callback());
      },
      close(callback) { server.closed = true; callback(); },
      closeAllConnections() {},
    });
    listeners.push(server);
    return server;
  }
  return { listeners, store, createServerFn, failWrites() { writeFailure = true; },
    create() { return createLanTaskBoard(async () => ({ status: 200, type: "text/plain", body: "ok" }), { store, createServerFn }); } };
}

test("LAN Qt inventory strips local evidence, database details and non-scalar fields", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    cases: [{ id: "case-1", title: "Mesh", passes: 2, region: "USA", scope: { patient: "private" }, path: "private" }],
    requests: [{ repository: "org/repo", pullRequest: null, issue: "github:issue:org/repo#5",
      state: "running", stage: "building", runtime: { exe: "private" }, login: "private" },
      { pullRequest: 12, skillPoints: 26, capture: true, skillRuns: ["private"],
        session: { routes: 4, checks: 8, failures: 0, nativeCases: 9, path: "private" } },
      { pullRequest: 13, skillPoints: 81, capture: true, session: { routes: ["private"], checks: 8, failures: 0, nativeCases: 9 } },
      { pullRequest: 15, stage: "needs_driver", smoke: [{ surface: "Qt", setup: "private", action: "B", expected: "C" }] },
      { pullRequest: 16, stage: "passed", script: { steps: 3, repairs: 1, locator: "private" } },
      { pullRequest: 17, stage: "failed", script: { steps: 1, repairs: 2 } },
      { pullRequest: 14, skillPoints: { patient: "private" }, capture: "private" }],
    evidence: "private",
  }));
  const response = await readLanDashboard("http://127.0.0.1", "/api/qt-ui-inventory");
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), {
    cases: [{ id: "case-1", title: "Mesh", passes: 2, region: "USA" }],
    requests: [{ repository: "org/repo", pullRequest: null, issue: "github:issue:org/repo#5",
      state: "running", stage: "building" },
      { pullRequest: 12, skillPoints: 26, capture: true, session: { routes: 4, checks: 8, failures: 0, nativeCases: 9 } },
      { pullRequest: 13 },
      { pullRequest: 15, stage: "needs_driver", smokeCount: 1 },
      { pullRequest: 16, stage: "passed", script: { steps: 3, repairs: 1 } },
      { pullRequest: 17, stage: "failed" },
      { pullRequest: 14 }],
  });
});

test("the read-only board excludes desktop routing diagnostics before fetching", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected fetch"));
  for (const name of ["routing", "assignments", "audit"]) {
    assert.equal(await readLanDashboard("http://127.0.0.1", `/api/workflow/${name}?limit=30`), null);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("one paired phone can only start known work and answer current questions, including across restart", async t => {
  const f = fixture();
  const host = "100.64.1.2", peer = "100.64.1.3";
  const submissions = [], answers = [], wakeups = [];
  const source = { id: "github:issue:acme/repo#4", repo: "acme/repo", number: 4, relation: "assigned",
    state: "open", kind: "issue", title: "Display", updatedAt: "2026-01-01T00:00:00Z" };
  const snapshot = { items: [source], sourceStatus: { githubIssues: { ok: true } } };
  const question = { requestId: "attention-" + "a".repeat(64), revision: 1, contentDigest: "b".repeat(64),
    question: "Which screen?", choices: [], context: [{ label: "private", value: "hidden" }] };
  let board;
  function boot() {
    const server = createDashboardServer({
      config: { port: 4173 },
      store: { ...f.store, read: (name, fallback) => name === "snapshot" ? snapshot : f.store.read(name, fallback) },
      ownerWorkRequests: { async submit(input) { submissions.push(input); return { deduplicated: false }; }, get() {}, list() {} },
      attentionBrowser: { listQuestions: async () => [
        { ...question, requestId: "attention-" + "d".repeat(64), question: "Another issue?" },
        ...(answers.length ? [] : [question]),
      ],
        async answer(input) { answers.push(input); }, reject() {}, later() {} },
    }, {
      backgroundWork: { signalAgency: ({ trigger }) => wakeups.push(trigger) },
      lanBoardFactory: (read, options) => board = createLanTaskBoard(read, {
        ...options, createServerFn: f.createServerFn, interfaces: () => ({ Tailscale: [{ address: host }] }),
      }),
    });
    t.after(() => server.close());
    return board.ready;
  }
  await boot();
  t.after(() => board.close());
  await board.configure({ enabled: true, host, allow: [peer] });
  let cookie;
  async function send(path, input, headers = {}, ip = peer) {
    const request = Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []);
    Object.assign(request, { socket: { remoteAddress: ip }, method: input ? "POST" : "GET",
      url: "/api/mobile/" + path, headers: { host: host + ":4174", origin: "http://" + host + ":4174",
        "x-mydashboard-action": "1", "content-type": "application/json", cookie, ...headers } });
    const response = { setHeader(key, value) { assert.equal(key, "Set-Cookie"); cookie = value.split(";")[0]; },
      writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
    await f.listeners.at(-1).handler(request, response);
    return response;
  }
  const start = { id: source.id, updatedAt: source.updatedAt, workType: "development", requestId: crypto.randomUUID() };
  assert.equal((await send("start", start)).status, 403);
  assert.deepEqual(JSON.parse((await send("status")).body), { paired: false });
  const { code } = await board.issueCode();
  assert.equal((await send("pair", { code }, {}, "100.64.1.4")).status, 403);
  assert.equal((await send("pair", { code }, { origin: "http://example.invalid" })).status, 403);
  assert.equal((await send("pair", { code })).status, 200);
  assert.ok(cookie);
  assert.equal((await send("pair", { code })).status, 403);
  assert.equal((await send("start", { ...start, title: "injected" })).status, 400);
  assert.equal((await send("start", { ...start, updatedAt: "old" })).status, 409);
  assert.equal((await send("start", { ...start, workType: "pull_request" })).status, 409);
  assert.equal((await send("start", start, { origin: "" })).status, 403);
  assert.equal((await send("approve", {})).status, 403);
  assert.equal(submissions.length, 0);
  assert.equal((await send("start", start)).status, 200);
  assert.deepEqual(submissions[0].issue, { repository: source.repo, number: source.number });
  await board.close();
  await boot();
  assert.equal((await send("start", { ...start, workType: "testing", requestId: crypto.randomUUID() })).status, 200);
  assert.equal(submissions[1].workType, "testing");
  const state = JSON.parse((await send("status")).body);
  assert.equal(state.question.question, "Another issue?");
  assert.equal(state.questions[1].question, question.question);
  assert.deepEqual(state.questions[1].context, []);
  const reply = { requestId: question.requestId, expectedRevision: 1, contentDigest: question.contentDigest,
    answer: { type: "text", text: "Main" } };
  assert.equal((await send("answer", { ...reply, expectedRevision: 2 })).status, 409);
  assert.equal((await send("answer", { ...reply, contentDigest: "c".repeat(64) })).status, 409);
  assert.equal(answers.length, 0);
  assert.equal((await send("answer", reply)).status, 200);
  assert.equal((await send("answer", reply)).status, 409);
  assert.deepEqual(answers, [reply]);
  assert.deepEqual(wakeups, ["owner_request_created", "owner_request_created", "user_answered"]);
  await board.revoke();
  assert.equal((await send("start", start)).status, 403);
  assert.equal(submissions.length, 2);
});

test("Tailscale board requires a local Tailscale interface and an exact read-only peer", async () => {
  const f = fixture();
  const host = "100.64.1.2";
  let reads = 0;
  const board = createLanTaskBoard(async () => {
    reads++;
    return { status: 200, type: "text/plain", body: "ok" };
  }, { createServerFn: f.createServerFn, interfaces: () => ({ Tailscale: [{ address: host }] }) });
  const config = { enabled: true, host, allow: ["100.127.2.3"] };
  await assert.rejects(board.configure({ ...config, host: "100.64.1.3" }), { statusCode: 409 });
  for (const ip of ["100.63.1.1", "100.128.1.1", "10.0.0.1", "100.64.0.0/10"]) {
    await assert.rejects(board.configure({ ...config, allow: [ip] }), { statusCode: 400 });
  }
  assert.equal(f.listeners.length, 0);
  await board.configure(config);
  async function request(remoteAddress, method) {
    const response = { writeHead(status) { this.status = status; }, end() {} };
    await f.listeners[0].handler({ socket: { remoteAddress }, headers: { host: host + ":4174" }, method, url: "/" }, response);
    return response.status;
  }
  assert.equal(await request("100.127.2.4", "GET"), 403);
  assert.equal(await request(config.allow[0], "POST"), 405);
  assert.equal(reads, 0);
  assert.equal(await request(config.allow[0], "GET"), 200);
  await board.close();
});

test("LAN settings survive restart, including disabled addresses", async () => {
  const f = fixture();
  const first = f.create();
  await first.configure(enabled);
  await first.close();
  const second = f.create();
  await second.ready;
  assert.deepEqual(second.view(), { ...enabled, url: "http://10.10.0.1:4174/", error: null });
  await second.configure({ ...enabled, enabled: false });
  await second.close();
  const third = f.create();
  await third.ready;
  assert.deepEqual(third.view(), { ...enabled, enabled: false, url: null, error: null });
  await third.close();
});

test("failed rebind or save preserves the working listener and saved settings", async () => {
  const f = fixture();
  const board = f.create();
  await board.configure(enabled);
  await assert.rejects(board.configure({ ...enabled, host: "10.0.0.99" }), { statusCode: 409 });
  assert.equal(f.listeners[0].closed, false);
  f.failWrites();
  await assert.rejects(board.configure({ ...enabled, host: "10.0.0.12" }), /disk unavailable/);
  assert.equal(f.listeners[2].closed, true);
  assert.equal(f.listeners[0].closed, false);
  await assert.rejects(board.configure({ ...enabled, enabled: false }), /disk unavailable/);
  assert.equal(board.view().enabled, true);
  await board.close();
  const restarted = f.create();
  await restarted.ready;
  assert.equal(restarted.view().host, enabled.host);
  await restarted.close();
});

test("restore bind failure keeps addresses editable and can be corrected", async () => {
  const f = fixture();
  await f.store.write("lan-task-board-settings", { ...enabled, host: "10.0.0.99" });
  const board = f.create();
  await board.ready;
  assert.equal(board.view().host, "10.0.0.99");
  assert.equal(board.view().url, null);
  assert.match(board.view().error, /无法恢复/);
  await board.configure(enabled);
  assert.equal(board.view().error, null);
  await board.close();
});

test("restored LAN listener enforces peer whitelist, GET-only access and revocation", async () => {
  const f = fixture();
  const board = f.create();
  await board.configure(enabled);
  const listener = f.listeners[0];
  async function request(address, method = "GET", host = "10.10.0.1:4174") {
    const response = { writeHead(status) { this.status = status; }, end() {} };
    await listener.handler({ socket: { remoteAddress: address }, headers: { host }, method, url: "/" }, response);
    return response.status;
  }
  assert.equal(await request(enabled.allow[0]), 200);
  assert.equal(await request("10.6.1.1"), 403);
  assert.equal(await request(enabled.allow[0], "POST"), 405);
  assert.equal(await request(enabled.allow[0], "GET", "attacker:4174"), 403);
  await board.configure({ ...enabled, enabled: false });
  assert.equal(await request(enabled.allow[0]), 403);
  await board.close();
});

test("settings read failure releases the form and preserves user input for retry", async () => {
  const handlers = new Map();
  const elements = { enabled: { checked: true }, host: { value: enabled.host }, allow: { value: enabled.allow.join("\n") } };
  const submit = { disabled: false };
  const status = { textContent: "" };
  const form = { elements, querySelector: () => submit, addEventListener: (name, fn) => handlers.set(name, fn) };
  const nodes = { "#lan-board-dialog": { showModal() {}, close() {} }, "#lan-board-form": form, "#lan-board-status": status,
    "#lan-board-open": { addEventListener: (_name, fn) => handlers.set("open", fn) }, "#lan-board-close": { addEventListener() {} } };
  let online = false;
  const calls = [];
  vm.runInNewContext(await readFile(new URL("../public/lan-board-settings.js", import.meta.url), "utf8"), {
    document: { querySelector: key => nodes[key] }, AbortSignal, TypeError,
    fetch: async (_url, options) => {
      calls.push(options);
      if (!online) throw new TypeError("Failed to fetch");
      return { ok: true, json: async () => ({ ...enabled, url: "http://10.10.0.1:4174/" }) };
    },
  });
  await handlers.get("open")();
  assert.equal(submit.disabled, false);
  assert.equal(elements.host.value, enabled.host);
  assert.match(status.textContent, /无法连接本机服务/);
  assert.ok(calls[0].signal instanceof AbortSignal);
  online = true;
  await handlers.get("submit")({ preventDefault() {} });
  assert.equal(submit.disabled, false);
  assert.match(status.textContent, /只读访问地址/);
});
