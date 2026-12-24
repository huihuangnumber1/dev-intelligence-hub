const dialog = document.querySelector("#lan-board-dialog");
const form = document.querySelector("#lan-board-form");
const status = document.querySelector("#lan-board-status");
const submit = form.querySelector('button[type="submit"]');
const pairing = document.querySelector("#lan-pairing");
const pairingStatus = document.querySelector("#lan-code-status");

async function request(settings, path = "") {
  const response = await fetch("/api/lan-task-board" + path, { signal: AbortSignal.timeout(15_000), ...(settings ? {
    method: "POST",
    headers: { "content-type": "application/json", "x-mydashboard-action": "1" },
    body: JSON.stringify(settings),
  } : { cache: "no-store" }) });
  const body = await response.json();
  if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "无法更新看板");
  return body;
}

function show(settings) {
  form.elements.enabled.checked = settings.enabled;
  form.elements.host.value = settings.host;
  form.elements.allow.value = settings.allow.join("\n");
  status.textContent = settings.error || (settings.url ? `${settings.paired ? "手机访问地址" : "只读访问地址"} ${settings.url}` : "局域网查看已关闭");
  if (pairing) {
    pairing.hidden = !settings.canPair;
    pairingStatus.textContent = settings.paired ? `已配对 · ${settings.allow[0]}` : "";
  }
}

pairing?.addEventListener("click", async event => {
  const button = event.target.closest("button");
  if (!button) return;
  button.disabled = true;
  try {
    if (button.id === "lan-code") {
      const result = await request({}, "/pair");
      pairingStatus.textContent = `${result.code} · 5 分钟内在 ${result.peer} 的看板点「配对手机」输入，仅可使用一次。`;
    } else {
      show(await request({}, "/revoke"));
      pairingStatus.textContent = "已撤销配对，手机恢复只读。";
    }
  } catch (error) {
    showError(error);
  } finally {
    button.disabled = false;
  }
});

function showError(error) {
  status.textContent = error instanceof TypeError || ["TimeoutError", "AbortError"].includes(error.name)
    ? "无法连接本机服务，请检查服务状态后重试；当前填写的设置已保留。"
    : error.message;
}

document.querySelector("#lan-board-open").addEventListener("click", async () => {
  status.textContent = "正在读取设置…";
  submit.disabled = true;
  dialog.showModal();
  try {
    show(await request());
  } catch (error) {
    showError(error);
  } finally {
    submit.disabled = false;
  }
});
document.querySelector("#lan-board-close").addEventListener("click", () => dialog.close());

form.addEventListener("submit", async event => {
  event.preventDefault();
  submit.disabled = true;
  try {
    show(await request({
      enabled: form.elements.enabled.checked,
      host: form.elements.host.value.trim(),
      allow: form.elements.allow.value.split(/[\s,，]+/u).filter(Boolean),
    }));
  } catch (error) {
    showError(error);
  } finally {
    submit.disabled = false;
  }
});
