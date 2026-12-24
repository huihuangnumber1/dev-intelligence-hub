import { escapeHtml } from "./view-format.js";

// Tailscale IPs use HTTP, where randomUUID is unavailable in some browsers.
export function mobileRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return hex.replace(/^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})$/, "$1-$2-$3-$4-$5");
}

export function createMobileControl(redraw, showQuestions) {
  const pair = document.querySelector("#mobile-pair");
  const dialog = document.querySelector("#mobile-dialog");
  let paired = false;
  let revision = 0;

  async function request(action, body) {
    const response = await fetch("/api/mobile/" + action, {
      method: body ? "POST" : "GET", cache: "no-store",
      headers: { "x-mydashboard-action": "1", "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(35_000),
    });
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 403 && paired) update({});
      throw new Error(result.error || "操作未成功，请刷新后重试");
    }
    return result;
  }

  function update(data) {
    const changed = paired !== Boolean(data.paired);
    paired = Boolean(data.paired);
    pair.hidden = paired;
    showQuestions(paired ? data.questions ?? (data.question ? [data.question] : []) : []);
    document.body.classList.toggle("mobile-paired", paired);
    if (changed) redraw();
  }

  async function refresh() {
    const current = ++revision;
    try {
      const data = await request("status");
      if (current === revision) update(data);
    } catch {
      // Keep an open reply intact during a temporary disconnect.
    }
  }

  function open(item) {
    dialog.innerHTML = `<form class="detail">
      <h2 id="mobile-title">${item ? escapeHtml(item.question) : "配对手机"}</h2>
      ${item ? `<p>${escapeHtml(item.role || "任务")} · 答复后继续原任务</p>
        ${(item.context ?? []).map(row => `<p>${escapeHtml(row.label)} · ${escapeHtml(row.value)}</p>`).join("")}
        ${item.choices.map(choice => `<button class="secondary-button" type="submit" data-choice="${escapeHtml(choice.id)}" formnovalidate>${escapeHtml(choice.label)}${choice.description ? " · " + escapeHtml(choice.description) : ""}</button>`).join("")}
        <label>文字答复<textarea name="answer" required maxlength="4096" rows="4"></textarea></label>` :
        `<p>在电脑看板点「局域网查看 → 生成配对码」。配对后可发起开发、测试及答复请示。</p>
        <label>8 位配对码<input name="code" inputmode="numeric" pattern="[0-9]{8}" maxlength="8" autocomplete="one-time-code" required></label>`}
      <output role="status"></output>
      <button type="submit" class="refresh-button">${item ? "提交文字答复" : "完成配对"}</button>
      <button type="button" class="secondary-button">${item ? "稍后再看" : "取消"}</button>
    </form>`;
    const form = dialog.querySelector("form");
    form.querySelector('[type="button"]').onclick = () => dialog.close();
    form.onsubmit = async event => {
      event.preventDefault();
      const choiceId = event.submitter?.dataset.choice;
      const text = form.elements.answer?.value.trim();
      if (item && !choiceId && !text) return;
      const buttons = form.querySelectorAll("button");
      buttons.forEach(button => { button.disabled = true; });
      try {
        if (item) {
          await request("answer", {
            requestId: item.requestId, expectedRevision: item.revision, contentDigest: item.contentDigest,
            answer: choiceId ? { type: "choice", choiceId } : { type: "text", text },
          });
          revision++;
          showQuestions([], item.requestId);
        } else {
          await request("pair", { code: form.elements.code.value });
        }
        if (dialog.contains(form)) dialog.close();
        await refresh();
      } catch (error) {
        form.querySelector("output").textContent = error.message;
        buttons.forEach(button => { button.disabled = false; });
        void refresh();
      }
    };
    dialog.showModal();
  }
  pair.onclick = () => open(null);
  void refresh();
  setInterval(() => { if (!document.hidden) void refresh(); }, 15_000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(); });
  return {
    get paired() { return paired; },
    reply: open,
    start: (item, workType, requestId) => request("start", {
      id: item.id, updatedAt: item.updatedAt, workType, requestId,
    }),
  };
}
