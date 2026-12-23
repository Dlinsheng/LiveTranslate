// LiveTranslate Edge Tab Audio — popup 脚本

const statusEl = document.getElementById("status");
const deviceNoticeEl = document.getElementById("deviceNotice");
const playbackInfoEl = document.getElementById("playbackInfo");
const ttsStatus = document.getElementById("ttsStatus");
const tabsEl = document.getElementById("tabs");
const portRow = document.getElementById("portRow");
const portEl = document.getElementById("port");
const playThroughRow = document.getElementById("playThroughRow");
const playThroughEl = document.getElementById("playThrough");
const volumeRow = document.getElementById("volumeRow");
const volumeEl = document.getElementById("volume");
const volumeLabel = document.getElementById("volumeLabel");
const resetVolumeBtn = document.getElementById("resetVolume");
const outputModeRow = document.getElementById("outputModeRow");
const outputModeEl = document.getElementById("outputMode");
const sinkRow = document.getElementById("sinkRow");
const sinkIdEl = document.getElementById("sinkId");
const refreshDevicesBtn = document.getElementById("refreshDevices");
const startBtn = document.getElementById("start");
const stopBtn = document.getElementById("stop");

const MAX_VOLUME = 1.5;
const VOLUME_PERSIST_DEBOUNCE_MS = 150;
const INITIAL_STATUS_RETRY_DELAY_MS = 500;
const MAX_INITIAL_STATUS_RETRIES = 5;
const VALID_OUTPUT_MODES = new Set(["webaudio", "media"]);
const SETTINGS_DEFAULTS = {
  playThrough: true,
  volume: 0.9,
  port: 8799,
  outputMode: "webaudio",
  sinkId: "",
};

let selectedTabId = null;
let selectedSinkId = "";
let sinkSelectionPending = false;
let pollTimer = null;
let initialStatusRetryTimer = null;
let initialStatusRetries = 0;
let isStarting = false;
let isCapturing = false;
let statusResolved = false;
let currentStatus = "idle";
let actionSeq = 0;
let activeStartSeq = null;
let deviceEnumSeq = 0;
let volumePersistTimer = null;
let pendingVolume = null;
let volumeInteracting = false;

function clampVolume(value, fallback = SETTINGS_DEFAULTS.volume) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(MAX_VOLUME, Math.max(0, num));
}

function normalizeOutputMode(mode) {
  return VALID_OUTPUT_MODES.has(mode) ? mode : SETTINGS_DEFAULTS.outputMode;
}

function parseValidPort(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  const intPort = Math.round(num);
  if (intPort < 1 || intPort > 65535) return null;
  return intPort;
}

function clearInitialStatusRetry() {
  if (initialStatusRetryTimer !== null) {
    clearTimeout(initialStatusRetryTimer);
    initialStatusRetryTimer = null;
  }
}

function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.className = cls || "";
}

function setDeviceNotice(text, cls) {
  if (!deviceNoticeEl) return;
  if (!text) {
    deviceNoticeEl.textContent = "";
    deviceNoticeEl.className = "";
    deviceNoticeEl.style.display = "none";
    return;
  }
  deviceNoticeEl.textContent = text;
  deviceNoticeEl.className = cls || "";
  deviceNoticeEl.style.display = "block";
}

function updateVolumeUI(percent) {
  const clampedPct = Math.round(Math.min(MAX_VOLUME * 100, Math.max(0, Number(percent) || 0)));
  volumeEl.value = clampedPct;
  volumeLabel.textContent = clampedPct + "%";
  const boosted = clampedPct > 100;
  volumeLabel.classList.toggle("boost", boosted);
  volumeLabel.title = boosted
    ? "已启用增益放大与 2x 过采样防爆音软限幅"
    : "0–100% 纯增益直通";
}

function updateControlStates() {
  const startingLocked = isStarting || activeStartSeq !== null || currentStatus === "starting";
  // 初始状态未返回前也禁用端口输入，避免捕获中重开弹窗时抢先改写端口
  const portLocked = !statusResolved || startingLocked || isCapturing;
  const playEnabled = playThroughEl.checked && !startingLocked;

  if (portRow) portRow.classList.toggle("disabled", portLocked);
  portEl.disabled = portLocked;

  if (playThroughRow) playThroughRow.classList.toggle("disabled", startingLocked);
  playThroughEl.disabled = startingLocked;
  startBtn.disabled = startingLocked;

  [volumeRow, outputModeRow, sinkRow].forEach((row) => row.classList.toggle("disabled", !playEnabled));
  volumeEl.disabled = !playEnabled;
  resetVolumeBtn.disabled = !playEnabled;
  outputModeEl.disabled = !playEnabled;
  sinkIdEl.disabled = !playEnabled;
  refreshDevicesBtn.disabled = !playEnabled;
}

function sendSettingsUpdate(patch, persist = true) {
  return chrome.runtime
    .sendMessage({ action: "updateSettings", patch, persist })
    .catch(() => null);
}

function clearVolumePersistTimer() {
  if (volumePersistTimer !== null) {
    clearTimeout(volumePersistTimer);
    volumePersistTimer = null;
  }
}

function handleVolumeInput(percent) {
  const clampedPct = Math.round(Math.min(MAX_VOLUME * 100, Math.max(0, Number(percent) || 0)));
  volumeInteracting = true;
  updateVolumeUI(clampedPct);
  const volume = clampVolume(clampedPct / 100, SETTINGS_DEFAULTS.volume);
  pendingVolume = volume;
  // 拖动过程中立即下发实时音量，但不触发持久化写入
  sendSettingsUpdate({ volume }, false);
  clearVolumePersistTimer();
  volumePersistTimer = setTimeout(() => {
    volumePersistTimer = null;
    const toPersist = pendingVolume;
    pendingVolume = null;
    volumeInteracting = false;
    if (toPersist !== null) {
      sendSettingsUpdate({ volume: toPersist }, true);
    }
  }, VOLUME_PERSIST_DEBOUNCE_MS);
}

function flushVolumePercent(percent) {
  clearVolumePersistTimer();
  const clampedPct = Math.round(Math.min(MAX_VOLUME * 100, Math.max(0, Number(percent) || 0)));
  updateVolumeUI(clampedPct);
  const volume = clampVolume(clampedPct / 100, SETTINGS_DEFAULTS.volume);
  pendingVolume = null;
  volumeInteracting = false;
  sendSettingsUpdate({ volume }, true);
}

function flushPendingVolume() {
  if (pendingVolume === null) return;
  clearVolumePersistTimer();
  const toPersist = pendingVolume;
  pendingVolume = null;
  volumeInteracting = false;
  sendSettingsUpdate({ volume: toPersist }, true);
}

function formatPlaybackInfo(info, volume, playbackError, playbackReady) {
  const parts = [];
  if (info && typeof info === "object") {
    if (info.sampleRate) {
      const rateKhz = (info.sampleRate / 1000).toFixed(info.sampleRate % 1000 === 0 ? 0 : 1);
      parts.push("处理 " + rateKhz + "kHz");
    }
    if (info.channelCount) {
      parts.push(info.channelCount + "声道");
    }
    const modeText =
      info.outputMode === "media" ? "媒体元素回放（兼容模式）" : "Web Audio 直出";
    parts.push(modeText);
    if (info.boostActive) {
      const pct = Math.round(clampVolume(volume, 1) * 100);
      parts.push(pct + "% 2x软限幅");
    }
    if (info.sinkFallback) {
      parts.push("目标设备不可用，已回退默认");
    }
  } else if (playbackReady === false && playbackError) {
    parts.push("回放未就绪");
  }
  if (playbackError) {
    parts.push("回放异常：" + playbackError);
  }
  if (!parts.length) return "";
  return "🎧 " + parts.join(" · ");
}

function ensureSinkOptionExists(targetSink) {
  sinkIdEl.innerHTML = "";
  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = "跟随系统默认设备（推荐）";
  sinkIdEl.appendChild(defaultOpt);

  if (targetSink) {
    const missingOpt = document.createElement("option");
    missingOpt.value = targetSink;
    missingOpt.textContent = "已保存的设备（当前未检测到）";
    sinkIdEl.appendChild(missingOpt);
  }
  sinkIdEl.value = targetSink || "";
}

function selectSinkOption(targetSink) {
  const value = typeof targetSink === "string" ? targetSink : "";
  const options = Array.from(sinkIdEl.options || []);
  const hasOption = options.some((opt) => opt && opt.value === value);
  if (!hasOption && value) {
    const missingOpt = document.createElement("option");
    missingOpt.value = value;
    missingOpt.textContent = "已保存的设备（当前未检测到）";
    sinkIdEl.appendChild(missingOpt);
  }
  sinkIdEl.value = value;
}

async function openPermissionPage() {
  const url = chrome.runtime.getURL("permissions.html");
  if (chrome.tabs && chrome.tabs.create) {
    await chrome.tabs.create({ url });
  }
}

async function loadOutputDevices(_hintSinkId, triggerPermissionPage = false) {
  const mySeq = ++deviceEnumSeq;
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
    if (mySeq !== deviceEnumSeq) return;
    // API 不可用时不覆盖内存中保存的 selectedSinkId
    ensureSinkOptionExists(selectedSinkId);
    if (triggerPermissionPage) {
      setDeviceNotice("当前浏览器环境不支持枚举输出设备，已保留原设备设置。", "err");
    }
    return;
  }

  let devices = [];
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch (e) {
    if (mySeq !== deviceEnumSeq) return;
    // 枚举失败时不覆盖内存中保存的 selectedSinkId
    ensureSinkOptionExists(selectedSinkId);
    if (triggerPermissionPage) {
      setDeviceNotice("读取输出设备失败：" + (e.message || e) + "，已保留原设备设置。", "err");
    }
    return;
  }

  if (mySeq !== deviceEnumSeq) return;

  const rawOutputs = devices.filter((d) => d.kind === "audiooutput");
  const outputs = rawOutputs.filter((d) => d.deviceId !== "default" && d.label);

  if (triggerPermissionPage && outputs.length === 0) {
    try {
      await openPermissionPage();
      if (mySeq !== deviceEnumSeq) return;
      setDeviceNotice(
        "输出设备名称尚未授权，已打开授权页面。请求麦克风权限并完成授权后（临时音频轨道会立即关闭），请关闭该标签页并重新打开弹窗。",
        ""
      );
    } catch (e) {
      if (mySeq !== deviceEnumSeq) return;
      setDeviceNotice("无法打开授权页面：" + (e.message || e), "err");
    }
  } else if (triggerPermissionPage && outputs.length > 0) {
    setDeviceNotice("已读取 " + outputs.length + " 个输出设备。", "ok");
  }

  // 渲染时始终读取最新的 selectedSinkId，避免过期异步枚举覆盖用户新选择
  const latestSinkId = selectedSinkId;
  sinkIdEl.innerHTML = "";
  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = "跟随系统默认设备（推荐）";
  sinkIdEl.appendChild(defaultOpt);

  let foundTarget = latestSinkId === "";
  outputs.forEach((d) => {
    const opt = document.createElement("option");
    opt.value = d.deviceId;
    opt.textContent = d.label;
    if (d.deviceId === latestSinkId) foundTarget = true;
    sinkIdEl.appendChild(opt);
  });

  if (!foundTarget && latestSinkId) {
    const missingOpt = document.createElement("option");
    missingOpt.value = latestSinkId;
    missingOpt.textContent = "已保存的设备（当前未检测到）";
    sinkIdEl.appendChild(missingOpt);
  }
  sinkIdEl.value = latestSinkId;
}

volumeEl.addEventListener("input", () => {
  handleVolumeInput(volumeEl.value);
});

volumeEl.addEventListener("change", () => {
  flushVolumePercent(volumeEl.value);
});

resetVolumeBtn.addEventListener("click", () => {
  flushVolumePercent(100);
});

playThroughEl.addEventListener("change", () => {
  updateControlStates();
  sendSettingsUpdate({ playThrough: playThroughEl.checked }, true);
});

outputModeEl.addEventListener("change", () => {
  const outputMode = normalizeOutputMode(outputModeEl.value);
  sendSettingsUpdate({ outputMode }, true);
});

sinkIdEl.addEventListener("change", () => {
  selectedSinkId = sinkIdEl.value || "";
  sinkSelectionPending = true;
  sendSettingsUpdate({ sinkId: selectedSinkId }, true).finally(() => {
    sinkSelectionPending = false;
  });
});

portEl.addEventListener("change", async () => {
  if (!statusResolved || isCapturing || isStarting || activeStartSeq !== null || currentStatus === "starting") return;
  const parsedPort = parseValidPort(portEl.value);
  if (parsedPort === null) {
    const st = await chrome.runtime.sendMessage({ action: "status" }).catch(() => null);
    const fallbackPort =
      st && typeof st.port === "number" ? st.port : SETTINGS_DEFAULTS.port;
    portEl.value = fallbackPort;
    setStatus("❌ 端口必须在 1–65535 之间，已恢复为 " + fallbackPort + "。", "err");
    return;
  }
  portEl.value = parsedPort;
  const resp = await sendSettingsUpdate({ port: parsedPort }, true);
  if (resp && resp.ok === false) {
    if (resp.state && typeof resp.state.port === "number") {
      portEl.value = resp.state.port;
    }
    if (resp.error) {
      setStatus("❌ " + resp.error, "err");
    }
    startPolling();
  } else if (resp && resp.state && typeof resp.state.port === "number") {
    portEl.value = resp.state.port;
  }
});

refreshDevicesBtn.addEventListener("click", () => {
  loadOutputDevices(selectedSinkId, true);
});

window.addEventListener("pagehide", () => {
  clearInitialStatusRetry();
  flushPendingVolume();
});

function renderTabs(tabs, preferredActiveTabId = null) {
  tabsEl.innerHTML = "";
  // 默认优先当前窗口的活动页，确保与浏览器授予 tabCapture 的标签页一致
  const preferred =
    preferredActiveTabId !== null ? tabs.find((t) => t.id === preferredActiveTabId) : null;
  const active = preferred || tabs.find((t) => t.active);
  const audible = tabs.filter((t) => t.audible);
  let defaultId = active ? active.id : (audible.length ? audible[0].id : (tabs[0] ? tabs[0].id : null));
  selectedTabId = defaultId;

  if (!tabs.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "没有找到标签页";
    tabsEl.appendChild(empty);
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
    title.title = (t.title || "") + "\n" + (t.url || "");
    div.appendChild(radio);
    div.appendChild(title);
    tabsEl.appendChild(div);
  });
}

function syncControlsFromStatus(st) {
  if (!st || !st.capturing) return;
  if (typeof st.port === "number" && document.activeElement !== portEl) {
    portEl.value = st.port;
  }
  if (typeof st.playThrough === "boolean" && document.activeElement !== playThroughEl) {
    playThroughEl.checked = st.playThrough;
  }
  if (st.outputMode && document.activeElement !== outputModeEl) {
    outputModeEl.value = normalizeOutputMode(st.outputMode);
  }
  if (
    typeof st.sinkId === "string" &&
    !sinkSelectionPending &&
    document.activeElement !== sinkIdEl &&
    st.sinkId !== selectedSinkId
  ) {
    selectedSinkId = st.sinkId;
    selectSinkOption(selectedSinkId);
  }
  if (
    typeof st.volume === "number" &&
    !volumeInteracting &&
    pendingVolume === null &&
    document.activeElement !== volumeEl
  ) {
    updateVolumeUI(Math.round(clampVolume(st.volume, SETTINGS_DEFAULTS.volume) * 100));
  }
}

function applyStatusSnapshot(st) {
  clearInitialStatusRetry();
  initialStatusRetries = 0;
  statusResolved = true;
  isCapturing = Boolean(st?.capturing);
  if (activeStartSeq !== null) {
    // 当前有进行中的启动请求，不允许旧轮询提前解除启动锁
    currentStatus = "starting";
    updateControlStates();
    return;
  }
  currentStatus = st?.status || "idle";
  if (currentStatus !== "starting") {
    isStarting = false;
  }
  syncControlsFromStatus(st);
  updateControlStates();

  ttsStatus.style.display = st?.capturing && st.ttsMuted ? "flex" : "none";
  const showPlaybackBox =
    st?.capturing && (st.playThrough !== false || st.playbackError || st.playbackInfo);
  const infoText = showPlaybackBox
    ? formatPlaybackInfo(st.playbackInfo, st.volume, st.playbackError, st.playbackReady)
    : "";
  if (infoText) {
    playbackInfoEl.textContent = infoText;
    playbackInfoEl.classList.toggle("has-err", Boolean(st?.playbackError));
    playbackInfoEl.style.display = "block";
  } else {
    playbackInfoEl.textContent = "";
    playbackInfoEl.classList.remove("has-err");
    playbackInfoEl.style.display = "none";
  }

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
    setStatus("⏳ 等待 LiveTranslate 监听端口 " + (st.port || SETTINGS_DEFAULTS.port) + "…", "");
  } else {
    setStatus("⏳ " + (st.status || "启动中") + "：\n" + (st.title || ""), "");
  }
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  async function refresh() {
    const reqAtActionSeq = actionSeq;
    try {
      const st = await chrome.runtime.sendMessage({ action: "status" });
      if (reqAtActionSeq !== actionSeq) {
        return;
      }
      applyStatusSnapshot(st);
    } catch (e) {
      if (reqAtActionSeq !== actionSeq || activeStartSeq !== null) return;
      setStatus("状态读取失败：" + (e.message || e), "err");
    }
  }
  refresh();
  pollTimer = setInterval(refresh, 1000);
}

function formatStartError(errText) {
  const msg = String(errText || "启动失败");
  if (/getMediaStreamId|activeTab|not been invoked|permission/i.test(msg) && !msg.includes("扩展图标")) {
    return msg + "（请先切换到目标标签页，点击工具栏上的扩展图标后再点开始捕获）";
  }
  return msg;
}

startBtn.addEventListener("click", async () => {
  if (selectedTabId === null) {
    setStatus("请先选择一个标签页", "err");
    return;
  }
  const parsedPort = parseValidPort(portEl.value);
  if (parsedPort === null) {
    setStatus("❌ 端口必须在 1–65535 之间", "err");
    return;
  }
  portEl.value = parsedPort;
  clearInitialStatusRetry();
  flushPendingVolume();
  const port = parsedPort;
  const playThrough = playThroughEl.checked;
  const volume = clampVolume(Number(volumeEl.value) / 100, SETTINGS_DEFAULTS.volume);
  const outputMode = normalizeOutputMode(outputModeEl.value);
  const sinkId = selectedSinkId;

  const myStartSeq = ++actionSeq;
  activeStartSeq = myStartSeq;
  isStarting = true;
  currentStatus = "starting";
  updateControlStates();
  try {
    setStatus("正在启动…", "");
    const resp = await chrome.runtime.sendMessage({
      action: "start",
      tabId: selectedTabId,
      port,
      playThrough,
      volume,
      outputMode,
      sinkId,
    });
    if (actionSeq !== myStartSeq || activeStartSeq !== myStartSeq) return;
    activeStartSeq = null;
    isStarting = false;
    if (!resp || !resp.ok) {
      currentStatus = "error";
      isCapturing = false;
      updateControlStates();
      setStatus("❌ " + formatStartError(resp && resp.error ? resp.error : "启动失败"), "err");
      return;
    }
    statusResolved = true;
    isCapturing = true;
    currentStatus = "streaming";
    updateControlStates();
    setStatus("已启动。若 LiveTranslate 未运行，将自动重连。", "ok");
    startPolling();
  } catch (e) {
    if (actionSeq !== myStartSeq || activeStartSeq !== myStartSeq) return;
    activeStartSeq = null;
    isStarting = false;
    isCapturing = false;
    currentStatus = "error";
    updateControlStates();
    setStatus("❌ " + formatStartError(e && e.message ? e.message : e), "err");
  }
});

stopBtn.addEventListener("click", async () => {
  clearInitialStatusRetry();
  const myStopSeq = ++actionSeq;
  try {
    const result = await chrome.runtime.sendMessage({ action: "stop" });
    if (myStopSeq !== actionSeq) return;
    if (!result?.ok) throw new Error(result?.error || "停止失败");
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    statusResolved = true;
    activeStartSeq = null;
    isStarting = false;
    isCapturing = false;
    currentStatus = "idle";
    updateControlStates();
    setStatus("已停止捕获。", "");
    playbackInfoEl.textContent = "";
    playbackInfoEl.classList.remove("has-err");
    playbackInfoEl.style.display = "none";
    ttsStatus.style.display = "none";
  } catch (e) {
    if (myStopSeq !== actionSeq) return;
    activeStartSeq = null;
    isStarting = false;
    setStatus("❌ " + (e.message || e), "err");
    try {
      const st = await chrome.runtime.sendMessage({ action: "status" });
      if (myStopSeq === actionSeq && st) {
        applyStatusSnapshot(st);
        if (st.capturing || st.status === "error" || st.status === "starting") {
          startPolling();
        }
        return;
      }
    } catch (_) {
      // 二次读取也失败时解除 starting 锁并恢复轮询，避免界面永久卡死
    }
    if (myStopSeq !== actionSeq) return;
    if (currentStatus === "starting") {
      currentStatus = "error";
    }
    updateControlStates();
    startPolling();
  }
});

async function loadTabs() {
  try {
    const [tabs, activeInWindow] = await Promise.all([
      chrome.tabs.query({}),
      chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []),
    ]);
    const preferredActiveId =
      Array.isArray(activeInWindow) && activeInWindow[0] ? activeInWindow[0].id : null;
    renderTabs(tabs, preferredActiveId);
  } catch (e) {
    tabsEl.innerHTML = "";
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "读取标签页失败：" + (e.message || e);
    tabsEl.appendChild(empty);
  }
}

async function loadInitialStatus() {
  const reqAtActionSeq = actionSeq;
  try {
    const st = await chrome.runtime.sendMessage({ action: "status" });
    if (reqAtActionSeq !== actionSeq) {
      return;
    }
    if (st) {
      applyStatusSnapshot(st);
      if (st.capturing || st.status === "error" || st.status === "starting") {
        startPolling();
      }
      return;
    }
  } catch (e) {
    if (reqAtActionSeq !== actionSeq) {
      return;
    }
  }
  // 初次状态读取失败时安排有限重试，避免端口输入框在 SW 瞬时异常后永久锁定
  if (!statusResolved && reqAtActionSeq === actionSeq) {
    if (initialStatusRetries < MAX_INITIAL_STATUS_RETRIES) {
      initialStatusRetries += 1;
      setStatus("正在读取捕获状态…", "");
      clearInitialStatusRetry();
      initialStatusRetryTimer = setTimeout(() => {
        initialStatusRetryTimer = null;
        if (!statusResolved && actionSeq === reqAtActionSeq) {
          loadInitialStatus();
        }
      }, INITIAL_STATUS_RETRY_DELAY_MS);
    } else {
      setStatus("状态读取失败，请点击「停止捕获」或重新打开弹窗重试。", "err");
    }
  }
  updateControlStates();
}

(async function init() {
  try {
    const got = await chrome.storage.local.get(SETTINGS_DEFAULTS);
    playThroughEl.checked = got.playThrough === true;
    const vol = Math.round(clampVolume(got.volume, SETTINGS_DEFAULTS.volume) * 100);
    updateVolumeUI(vol);
    outputModeEl.value = normalizeOutputMode(got.outputMode);
    selectedSinkId = typeof got.sinkId === "string" ? got.sinkId : "";
    if (got.port) portEl.value = Number(got.port) || SETTINGS_DEFAULTS.port;
  } catch (e) {
    // 忽略读取异常，保留默认值
  }
  updateControlStates();

  // 标签页列表、设备枚举与初始状态查询完全并行，互不阻塞
  await Promise.allSettled([
    loadTabs(),
    loadOutputDevices(selectedSinkId, false),
    loadInitialStatus(),
  ]);
})();
