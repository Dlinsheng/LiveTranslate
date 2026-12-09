// LiveTranslate Edge Tab Audio — MV3 service worker
// 职责：接收 popup 指令，调用 tabCapture.getMediaStreamId，在 offscreen 文档中抓流；
// 可选「边捕获边播放」：静音标签页原声，由 offscreen 把捕获音频回放到默认输出设备（耳机）。

const state = {
  capturing: false,
  tabId: null,
  title: null,
  url: null,
  status: "idle", // idle | starting | streaming | reconnecting | error | stopped
  wsConnected: false,
  port: 8799,
  error: null,
  playThrough: true,
  volume: 0.9,
  prevMuted: false,
  mutedByUs: false,
  ttsMuted: false,
  ttsMutedTabByUs: false,
  captureId: null,
};

const DEFAULTS = { playThrough: true, volume: 0.9, port: 8799 };
// MV3 may suspend this worker while the offscreen document is capturing.
let operations = chrome.storage.session.get("captureState").then(({ captureState }) => {
  if (captureState) Object.assign(state, captureState);
}).catch(console.warn);

function serialize(operation) {
  const next = operations.then(operation);
  operations = next.catch(console.warn);
  return next;
}

function saveCaptureState() {
  return chrome.storage.session.set({ captureState: { ...state } });
}

async function loadSettings() {
  try {
    const got = await chrome.storage.local.get(DEFAULTS);
    state.port = Number(got.port) || 8799;
    state.playThrough = got.playThrough === true;
    state.volume = Math.min(1, Math.max(0, Number(got.volume ?? 0.9) || 0));
  } catch (e) {
    // 忽略
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.action === "start") {
    serialize(() => startCapture(msg.tabId, msg.port || state.port, msg.playThrough, msg.volume))
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true; // async response
  }
  if (msg.action === "stop") {
    serialize(stopCapture).then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (msg.action === "status") {
    operations.then(() => sendResponse({ ...state }));
    return true;
  }
  if (msg.action === "ttsMute") {
    serialize(async () => {
      if (!state.capturing || msg.captureId !== state.captureId) return;
      await setTtsMute(!!msg.muted);
    }).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.action === "internalStatus") {
    serialize(async () => {
      if (!state.capturing || msg.captureId !== state.captureId) return;
      Object.assign(state, msg.state || {});
      if (state.status === "stopped" || state.status === "error") {
        await stopCapture(state.status, state.error);
      } else {
        await saveCaptureState();
      }
    }).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  serialize(async () => {
    if (state.tabId === tabId) await stopCapture();
  });
});

// 页面跳转会让捕获流结束；若我们曾主动静音该标签页，务必恢复，避免"无声"遗留
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;
  serialize(async () => {
    if (state.tabId === tabId) await stopCapture();
  });
});

async function setTtsMute(muted) {
  state.ttsMuted = muted;
  if (!state.playThrough && state.tabId !== null) {
    if (muted && !state.ttsMutedTabByUs) {
      const tab = await chrome.tabs.get(state.tabId);
      state.prevMuted = !!tab.mutedInfo?.muted;
      if (!state.prevMuted) {
        state.ttsMutedTabByUs = true;
        await saveCaptureState();
        await chrome.tabs.update(state.tabId, { muted: true });
      }
    } else if (!muted && state.ttsMutedTabByUs) {
      await restoreTabMute();
    }
  }
  await saveCaptureState();
}

async function restoreTabMute() {
  if (state.tabId === null || !(state.mutedByUs || state.ttsMutedTabByUs)) return;
  const tab = await chrome.tabs.get(state.tabId).catch(() => null);
  if (tab?.mutedInfo?.extensionId === chrome.runtime.id) {
    await chrome.tabs.update(state.tabId, { muted: state.prevMuted });
  }
  state.mutedByUs = state.ttsMutedTabByUs = false;
}

async function startCapture(tabId, port, playThrough, volume) {
  await stopCapture();
  await loadSettings();
  if (playThrough !== undefined) state.playThrough = playThrough !== false;
  if (volume !== undefined) state.volume = Math.min(1, Math.max(0, Number(volume) || 0));

  if (!chrome.tabCapture || !chrome.tabCapture.getMediaStreamId) {
    throw new Error("当前 Edge 版本不支持 tabCapture，请升级 Edge 后重试");
  }

  let streamId = null;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (e) {
    throw new Error("获取标签页音频流失败（getMediaStreamId）：" + (e.message || e));
  }
  if (!streamId) {
    throw new Error("Edge 未返回音频流 ID（可能该标签页尚未产生音频）");
  }

  const tab = await chrome.tabs.get(tabId);
  Object.assign(state, {
    capturing: true,
    tabId,
    title: tab.title || "",
    url: tab.url || "",
    status: "starting",
    port: Number(port) || state.port,
    wsConnected: false,
    error: null,
    prevMuted: !!(tab.mutedInfo && tab.mutedInfo.muted),
    mutedByUs: false,
    ttsMuted: false,
    ttsMutedTabByUs: false,
    captureId: crypto.randomUUID(),
  });

  try {
    await ensureOffscreen();
    await chrome.storage.local.set({ port: state.port, playThrough: state.playThrough, volume: state.volume });
    if (state.playThrough && !state.prevMuted) {
      state.mutedByUs = true;
      await saveCaptureState();
      await chrome.tabs.update(tabId, { muted: true });
    }
    await saveCaptureState();
    await chrome.runtime.sendMessage({
      action: "startStream", streamId, tabId, captureId: state.captureId,
      title: state.title, url: state.url, port: state.port,
      playThrough: state.playThrough, volume: state.volume,
    });
  } catch (e) {
    await stopCapture("error", String(e.message || e));
    throw e;
  }
}

async function stopCapture(status = "idle", error = null) {
  state.capturing = false;
  state.ttsMuted = false;
  try {
    await chrome.offscreen.closeDocument();
  } catch (e) {
    // 文档不存在等错误可忽略
  }
  await restoreTabMute();
  Object.assign(state, {
    capturing: false,
    tabId: null,
    title: null,
    url: null,
    status,
    error,
    wsConnected: false,
    prevMuted: false,
    mutedByUs: false,
    ttsMutedTabByUs: false,
    captureId: null,
  });
  await saveCaptureState();
}

async function ensureOffscreen() {
  // Chrome 116+ 的推荐检测方式
  try {
    if (chrome.runtime && chrome.runtime.getContexts) {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
      });
      if (contexts && contexts.length > 0) return;
    }
  } catch (e) {
    // 旧版本回退到 hasDocument
    try {
      if (chrome.offscreen && chrome.offscreen.hasDocument) {
        if (await chrome.offscreen.hasDocument()) return;
      }
    } catch (e2) {
      // 忽略，直接尝试创建
    }
  }
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA"],
    justification: "捕获所选标签页音频并以 PCM 推送到本机 LiveTranslate，同时回放到输出设备",
  });
}
