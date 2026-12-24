import { createServer } from "node:http";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";

const PORT = 4174;
const sessionSeconds = 30 * 24 * 60 * 60;
const digest = value => createHash("sha256").update(value).digest("hex");
function tailnetIPv4(value) {
  if (typeof value !== "string" || !isIPv4(value)) return false;
  const [first, second] = value.split(".").map(Number);
  return first === 100 && second >= 64 && second <= 127;
}

function privateIPv4(value) {
  if (typeof value !== "string" || !isIPv4(value)) return false;
  const [first, second] = value.split(".").map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

function settings(value) {
  if (value?.enabled === false && !value.host && !value.allow?.length) return { enabled: false, host: "", allow: [] };
  const permitted = tailnetIPv4(value?.host) ? tailnetIPv4 : privateIPv4;
  if (typeof value?.enabled !== "boolean" || !permitted(value.host) ||
      !Array.isArray(value.allow) || (value.enabled && value.allow.length < 1) || value.allow.length > 64 ||
      !value.allow.every(permitted)) {
    throw Object.assign(new Error("请填写同为局域网或 Tailscale 的 IPv4 地址，允许 1 到 64 台设备"), { statusCode: 400 });
  }
  return { enabled: value.enabled, host: value.host, allow: [...new Set(value.allow)] };
}

function send(response, status, type, body) {
  response.writeHead(status, {
    "Content-Type": type + "; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  response.end(body);
}

export function createLanTaskBoard(readPage, { store = null, mobile = null, port = PORT, createServerFn = createServer, interfaces = networkInterfaces } = {}) {
  let listener;
  let current = settings({ enabled: false });
  let queue = Promise.resolve();
  let disposed = false;
  let restoreError = null;
  let challenge = null;
  let session = null;
  const canPair = () => Boolean(!disposed && mobile && listener && tailnetIPv4(current.host) && current.allow.length === 1);
  const view = () => ({ ...current, allow: [...current.allow],
    url: listener ? `http://${current.host}:${port}/` : null,
    ...(canPair() ? { canPair: true, paired: session?.expiresAt > Date.now() } : {}),
    error: restoreError });

  function serialize(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  function issueCode() {
    return serialize(() => {
      if (!canPair()) throw Object.assign(new Error("配对需要只允许一台 Tailscale 设备"), { statusCode: 409 });
      challenge = { code: String(randomInt(10000000, 100000000)), expiresAt: Date.now() + 300_000, tries: 5 };
      return { code: challenge.code, peer: current.allow[0] };
    });
  }

  async function mobileRequest(request, response, allowed) {
    const json = (status, data) => send(response, status, "application/json", JSON.stringify(data));
    const deny = () => json(403, { error: "请在电脑上重新生成配对码" });
    const path = request.url;
    const reading = path === "/api/mobile/status" && request.method === "GET";
    if (!canPair() || (!reading && (request.method !== "POST" ||
        request.headers.origin !== `http://${current.host}:${port}` ||
        request.headers["content-type"]?.split(";")[0] !== "application/json")) ||
        request.headers["x-mydashboard-action"] !== "1" ||
        (!reading && !["/api/mobile/pair", "/api/mobile/start", "/api/mobile/answer"].includes(path))) return deny();
    const secret = /(?:^|;\s*)md_mobile=([a-f0-9]{64})(?:;|$)/u.exec(request.headers.cookie ?? "")?.[1];
    const valid = () => Boolean(allowed() && canPair() && secret && session?.expiresAt > Date.now() && session.digest === digest(secret));
    if (!valid() && path !== "/api/mobile/pair" && path !== "/api/mobile/status") return deny();
    const input = reading ? null : await mobile.read(request);
    if (!allowed() || !canPair()) return deny();
    if (path === "/api/mobile/pair") {
      return serialize(async () => {
        if (!allowed() || !canPair() || !challenge || challenge.expiresAt <= Date.now() || challenge.tries <= 0) return deny();
        if (input?.code !== challenge.code) {
          challenge.tries--;
          return challenge.tries ? json(400, { error: "配对码不正确" }) : deny();
        }
        challenge = null;
        const token = randomBytes(32).toString("hex");
        const paired = { digest: digest(token), expiresAt: Date.now() + sessionSeconds * 1000 };
        await store?.write("lan-task-board-settings", { ...current, paired });
        session = paired;
        response.setHeader("Set-Cookie", `md_mobile=${token}; HttpOnly; Path=/api/mobile/; SameSite=Strict; Max-Age=${sessionSeconds}`);
        return json(200, { paired: true });
      });
    }
    if (path === "/api/mobile/status" && !valid()) return json(200, { paired: false });
    if (!valid()) return deny();
    const data = await mobile.run(path, input, valid);
    if (!valid()) return deny();
    json(200, data);
  }

  async function stop(old) {
    if (!old) return;
    await new Promise(resolve => {
      old.close(resolve);
      old.closeAllConnections();
    });
  }

  function configure(value, persist = true) {
    const next = settings(value);
    return serialize(async () => {
      if (disposed) throw Object.assign(new Error("服务正在关闭"), { statusCode: 503 });
      // Shared address space is also used by ISPs. Only bind it on the local Tailscale adapter.
      if (next.enabled && tailnetIPv4(next.host) && !Object.entries(interfaces()).some(([name, entries]) =>
        /^tailscale\d*$/i.test(name) && entries.some(entry => entry.address === next.host))) {
        throw Object.assign(new Error("请先连接 Tailscale 并填写本机的 Tailscale IPv4 地址"), { statusCode: 409 });
      }
      if (listener && next.enabled && current.host === next.host) {
        if (persist) await store?.write("lan-task-board-settings", next);
        challenge = session = null;
        current = next;
        restoreError = null;
        return view();
      }
      if (!next.enabled) {
        if (persist) await store?.write("lan-task-board-settings", next);
        challenge = session = null;
        const old = listener;
        listener = undefined;
        current = next;
        restoreError = null;
        await stop(old);
        return view();
      }
      const candidate = createServerFn(async (request, response) => {
        const allowed = () => current.enabled && listener === candidate &&
          request.headers.host === `${current.host}:${port}` &&
          current.allow.includes(request.socket.remoteAddress);
        if (!allowed()) return send(response, 403, "text/plain", "此设备无访问权限");
        try {
          if (mobile && request.url.startsWith("/api/mobile/")) {
            return await mobileRequest(request, response, allowed);
          }
          if (request.method !== "GET") return send(response, 405, "text/plain", "只读看板");
          const result = await readPage(request.url, AbortSignal.timeout(10_000));
          if (response.destroyed) return;
          if (!allowed()) return send(response, 403, "text/plain", "此设备无访问权限");
          if (!result) return send(response, 404, "text/plain", "此内容仅本机可见");
          send(response, result.status, result.type, result.body);
        } catch (error) {
          if (!response.destroyed && request.url.startsWith("/api/mobile/")) {
            const code = [400, 403, 409, 413].includes(error?.statusCode) ? error.statusCode : 503;
            const message = code === 409 ? "内容已有变化，请刷新后重试" :
              error?.code === "OWNER_WORK_REQUEST_ROLE_NOT_READY" ? "执行岗位未启用或已暂停，请在电脑上恢复" : "暂时无法处理，请检查电脑端任务状态";
            return send(response, code, "application/json", JSON.stringify({ error: message }));
          }
          if (!response.destroyed) send(response, 503, "text/plain", "任务状态暂不可用");
        }
      });
      try {
        await new Promise((resolve, reject) => {
          candidate.once("error", reject);
          candidate.listen({ host: next.host, port, exclusive: true }, resolve);
        });
      } catch {
        throw Object.assign(new Error(`无法监听该地址，请检查本机 IP 和 ${port} 端口`), { statusCode: 409 });
      }
      try {
        if (persist) await store?.write("lan-task-board-settings", next);
      } catch (error) {
        await stop(candidate);
        throw error;
      }
      const old = listener;
      if (persist) challenge = session = null;
      listener = candidate;
      current = next;
      restoreError = null;
      await stop(old);
      return view();
    });
  }

  const ready = (async () => {
    if (!store) return;
    try {
      const raw = await store.read("lan-task-board-settings", { enabled: false });
      const saved = settings(raw);
      // Retain the saved addresses even when this machine's network has changed.
      current = saved;
      await configure(saved, false);
      if (canPair() && raw.paired?.expiresAt > Date.now() && /^[a-f0-9]{64}$/u.test(raw.paired.digest)) session = raw.paired;
    } catch {
      restoreError = "无法恢复局域网查看，请检查本机 IP、端口或已保存的设置后重新应用";
    }
  })();
  return { view, ready, issueCode, async configure(value) { await ready; return configure(value); },
    revoke: () => serialize(async () => {
      await store?.write("lan-task-board-settings", current);
      challenge = session = null;
      return view();
    }),
    async close() {
      disposed = true;
      await ready;
      await queue;
      const old = listener;
      listener = undefined;
      await stop(old);
    } };
}
