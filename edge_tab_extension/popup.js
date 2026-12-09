// LiveTranslate Edge Tab Audio — popup 脚本

const statusEl = document.getElementById("status");
const ttsStatus = document.getElementById("ttsStatus");
const tabsEl = document.getElementById("tabs");
const portEl = document.getElementById("port");
const playThroughEl = document.getElementById("playThrough");
const volumeEl = document.getElementById("volume");
const volumeLabel = document.getElementById("volumeLabel");
let selectedTabId = null;
let pollTimer = null;

const SETTINGS_DEFAULTS = { playThrough: true, volume: 0.9, port: 8799 };

volumeEl.addEventListener("input", () => {
  volumeLabel.textContent = volumeEl.value + "%";
  const volume = Number(volumeEl.value) / 100;
  chrome.storage.local.set({ volume });
  chrome.runtime.sendMessage({ action: "setVolume", volume }).catch(() => {});
});

function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.className = cls || "";
}

function renderTabs(tabs) {
  tabsEl.innerHTML = "";
  const audible = tabs.filter((t) => t.audible);
  let defaultId = audible.length ? audible[0].id : null;
  if (defaultId === null) {
    const active = tabs.find((t) => t.active);
    defaultId = active ? active.id : (tabs[0] ? tabs[0].id : null);
  }
  selectedTabId = defaultId;

  if (!tabs.length) {
    tabsEl.innerHTML = '<div class="empty">没有找到标签页</div>';
    return;
  }
  tabs.forEach((t) => {
    const div = document.createElement("div");
    div.className = "tab";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "tab";
    radio.value = String(t.id);
    radio.checked = t.id === selectedTabId;
    const select = () => {
      selectedTabId = t.id;
    };
    radio.addEventListener("change", select);
    div.addEventListener("click", (e) => {
      if (e.target !== radio) {
        radio.checked = true;
      }
      select();
    });
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = (t.audible ? "🔊 " : "") + (t.title || "(无标题)");
    title.title = t.title + "\n" + (t.url || "");
    div.appendChild(radio);
    div.appendChild(title);
    tabsEl.appendChild(div);
  });
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  async function refresh() {
    try {
      const st = await chrome.runtime.sendMessage({ action: "status" });
      ttsStatus.style.display = st?.capturing && st.ttsMuted ? "flex" : "none";
      if (st?.status === "error") {
        setStatus("❌ " + (st.error || "未知错误"), "err");
        return;
      }
      if (!st || !st.capturing) {
        setStatus("未捕获。请选择标签页后点击「开始捕获」。", "");
        return;
      }
      if (st.wsConnected) {
        setStatus("✅ 已连接，正在推送音频：\n" + (st.title || ""), "ok");
      } else if (st.status === "reconnecting") {
        setStatus("⏳ 等待 LiveTranslate 监听端口 " + (st.port || 8799) + "…", "");
      } else {
        setStatus("⏳ " + (st.status || "启动中") + "：\n" + (st.title || ""), "");
      }
    } catch (e) {
      setStatus("状态读取失败：" + (e.message || e), "err");
    }
  }
  refresh();
  pollTimer = setInterval(refresh, 1000);
}

document.getElementById("start").addEventListener("click", async () => {
  if (selectedTabId === null) {
    setStatus("请先选择一个标签页", "err");
    return;
  }
  const port = Number(portEl.value) || 8799;
  const playThrough = playThroughEl.checked;
  const volume = Number(volumeEl.value) / 100;
  try {
    setStatus("正在启动…", "");
    const resp = await chrome.runtime.sendMessage({
      action: "start",
      tabId: selectedTabId,
      port,
      playThrough,
      volume,
    });
    if (!resp || !resp.ok) {
      setStatus("❌ " + (resp && resp.error ? resp.error : "启动失败"), "err");
      return;
    }
    setStatus("已启动。若 LiveTranslate 未运行，将自动重连。", "ok");
    startPolling();
  } catch (e) {
    setStatus("❌ " + (e.message || e), "err");
  }
});

document.getElementById("stop").addEventListener("click", async () => {
  try {
    const result = await chrome.runtime.sendMessage({ action: "stop" });
    if (!result?.ok) throw new Error(result?.error || "停止失败");
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    setStatus("已停止捕获。", "");
    ttsStatus.style.display = "none";
  } catch (e) {
    setStatus("❌ " + (e.message || e), "err");
  }
});

(async function init() {
  // 恢复保存的设置
  try {
    const got = await chrome.storage.local.get(SETTINGS_DEFAULTS);
    playThroughEl.checked = got.playThrough === true;
    const vol = Math.round(Math.min(1, Math.max(0, Number(got.volume ?? 0.9) || 0)) * 100);
    volumeEl.value = vol;
    volumeLabel.textContent = vol + "%";
    if (got.port) portEl.value = Number(got.port) || 8799;
  } catch (e) {
    // 忽略
  }
  try {
    const tabs = await chrome.tabs.query({});
    renderTabs(tabs);
  } catch (e) {
    tabsEl.innerHTML = '<div class="empty">读取标签页失败：' + (e.message || e) + "</div>";
  }
  try {
    const st = await chrome.runtime.sendMessage({ action: "status" });
    if (st?.capturing || st?.status === "error") startPolling();
  } catch (e) {
    // background 尚未就绪，忽略
  }
})();
