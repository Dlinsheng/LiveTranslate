// LiveTranslate Edge Tab Audio — MV3 service worker
// 职责：接收 popup 指令，调用 tabCapture.getMediaStreamId，在 offscreen 文档中抓流；
// 集中管理用户设置与版本号（唯一权威来源），串行维护标签页静音归属与 offscreen 存活检测。

const MAX_VOLUME = 1.5;
const VALID_OUTPUT_MODES = new Set(["webaudio", "media"]);
const DEFAULTS = {
  playThrough: true,
  volume: 0.9,
  port: 8799,
  outputMode: "webaudio",
  sinkId: "",
};
const SETTING_KEYS = ["port", "playThrough", "volume", "outputMode", "sinkId"];
// 用户偏好（volume / outputMode / sinkId / playThrough）由后台唯一权威维护，不接受 internalStatus 回写覆盖
const INTERNAL_STATUS_FIELDS = new Set([
  "status",
  "wsConnected",
  "title",
  "url",
  "error",
  "ttsMuted",
  "playbackReady",
  "playbackError",
  "playbackInfo",
]);

const PING_TIMEOUT_MS = 2000;
const CONTROL_TIMEOUT_MS = 6500;
const LIVE_SYNC_RETRY_BACKOFF_MS = 5000;
const MAX_LIVE_SYNC_RETRIES = 3;
const PING_RETRY_DELAY_MS = 150;
const PING_MAX_ATTEMPTS = 2;
const START_STREAM_TIMEOUT_MS = 10000;
const STOP_STREAM_TIMEOUT_MS = 400;
const PIPELINE_LIVE_KEYS = ["playThrough", "outputMode", "sinkId"];

const state = {
  capturing: false,
  tabId: null,
  title: null,
  url: null,
  status: "idle", // idle | starting | streaming | reconnecting | error | stopped
  wsConnected: false,
  port: DEFAULTS.port,
  error: null,
  playThrough: DEFAULTS.playThrough,
  volume: DEFAULTS.volume,
  outputMode: DEFAULTS.outputMode,
  sinkId: DEFAULTS.sinkId,
  playbackReady: false,
  playbackError: null,
  playbackInfo: null,
  prevMuted: false,
  mutedByUs: false,
  ttsMuted: false,
  ttsMutedTabByUs: false,
  captureId: null,
  pendingMuteRestores: [],
};

let settingsVersion = 0;
const fieldVersions = {
  port: 0,
  playThrough: 0,
  volume: 0,
  outputMode: 0,
  sinkId: 0,
};
const syncedVersions = {
  playThrough: 0,
  volume: 0,
  outputMode: 0,
  sinkId: 0,
};

let initDone = false;
let startInFlightCount = 0;
let stopRequestedEpoch = 0;
const activeStartCancelFns = new Set();
let activeVolumeSync = null; // { captureId, promise }
let activePipelineSync = null; // { captureId, promise }
const liveSyncMeta = {
  playThrough: { retries: 0, nextRetryAt: 0, permanentFailVersion: -1 },
  volume: { retries: 0, nextRetryAt: 0, permanentFailVersion: -1 },
  outputMode: { retries: 0, nextRetryAt: 0, permanentFailVersion: -1 },
  sinkId: { retries: 0, nextRetryAt: 0, permanentFailVersion: -1 },
};
let storageWriteChain = Promise.resolve();
let muteOperations = Promise.resolve();
let lastSavedSessionJson = null;

function resetLiveSyncMeta(key = null) {
  if (key) {
    if (Object.prototype.hasOwnProperty.call(liveSyncMeta, key)) {
      liveSyncMeta[key] = { retries: 0, nextRetryAt: 0, permanentFailVersion: -1 };
    }
    return;
  }
  for (const k of Object.keys(liveSyncMeta)) {
    liveSyncMeta[k] = { retries: 0, nextRetryAt: 0, permanentFailVersion: -1 };
  }
}

function createStartCancelledError() {
  const err = new Error("启动已取消");
  err.__ltStartCancelled = true;
  return err;
}

function isStartCancelledError(err) {
  return Boolean(err && err.__ltStartCancelled === true);
}

function cancelInFlightStartWaits() {
  for (const fn of Array.from(activeStartCancelFns)) {
    try {
      fn();
    } catch (e) {
      // 忽略取消回调异常
    }
  }
  activeStartCancelFns.clear();
}

function assertStartNotCancelled(entryStopEpoch) {
  if (stopRequestedEpoch !== entryStopEpoch) {
    throw createStartCancelledError();
  }
}

function awaitCancellableStart(promise, entryStopEpoch, onCancelCleanup = null) {
  if (stopRequestedEpoch !== entryStopEpoch) {
    if (promise && typeof promise.catch === "function") {
      promise.catch(() => {});
    }
    if (typeof onCancelCleanup === "function") {
      try {
        onCancelCleanup();
      } catch (e) {
        // 忽略清理异常
      }
    }
    return Promise.reject(createStartCancelledError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cancel = () => {
      if (settled) return;
      settled = true;
      activeStartCancelFns.delete(cancel);
      if (typeof onCancelCleanup === "function") {
        try {
          onCancelCleanup();
        } catch (e) {
          // 忽略清理异常
        }
      }
      reject(createStartCancelledError());
    };
    activeStartCancelFns.add(cancel);
    const onResolve = (value) => {
      if (settled) return;
      settled = true;
      activeStartCancelFns.delete(cancel);
      if (stopRequestedEpoch !== entryStopEpoch) {
        reject(createStartCancelledError());
      } else {
        resolve(value);
      }
    };
    const onReject = (err) => {
      if (settled) return;
      settled = true;
      activeStartCancelFns.delete(cancel);
      if (stopRequestedEpoch !== entryStopEpoch) {
        reject(createStartCancelledError());
      } else {
        reject(err);
      }
    };
    if (promise && typeof promise.then === "function") {
      promise.then(onResolve, onReject);
    } else {
      onResolve(promise);
    }
  });
}

function isStartInFlight() {
  return startInFlightCount > 0;
}

function clampVolume(value, fallback = DEFAULTS.volume) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(MAX_VOLUME, Math.max(0, num));
}

function normalizeOutputMode(mode) {
  return VALID_OUTPUT_MODES.has(mode) ? mode : DEFAULTS.outputMode;
}

function normalizePort(value, fallback = DEFAULTS.port) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const intPort = Math.round(num);
  if (intPort < 1 || intPort > 65535) return fallback;
  return intPort;
}

function normalizeSinkId(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function normalizePatch(rawPatch) {
  const normalized = {};
  if (!rawPatch || typeof rawPatch !== "object") return normalized;
  if (Object.prototype.hasOwnProperty.call(rawPatch, "port") && rawPatch.port !== undefined) {
    normalized.port = normalizePort(rawPatch.port, state.port);
  }
  if (Object.prototype.hasOwnProperty.call(rawPatch, "playThrough") && rawPatch.playThrough !== undefined) {
    normalized.playThrough = rawPatch.playThrough === true;
  }
  if (Object.prototype.hasOwnProperty.call(rawPatch, "volume") && rawPatch.volume !== undefined) {
    normalized.volume = clampVolume(rawPatch.volume, state.volume);
  }
  if (Object.prototype.hasOwnProperty.call(rawPatch, "outputMode") && rawPatch.outputMode !== undefined) {
    normalized.outputMode = normalizeOutputMode(rawPatch.outputMode);
  }
  if (Object.prototype.hasOwnProperty.call(rawPatch, "sinkId") && rawPatch.sinkId !== undefined) {
    normalized.sinkId = normalizeSinkId(rawPatch.sinkId, state.sinkId);
  }
  return normalized;
}

function isEqualPlaybackInfo(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendMessageWithTimeout(msg, timeoutMs = PING_TIMEOUT_MS, registerCancel = null) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("消息响应超时：" + (msg && msg.action ? msg.action : "unknown")));
    }, timeoutMs);
    const cancel = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createStartCancelledError());
    };
    if (typeof registerCancel === "function") {
      registerCancel(cancel);
    }
    Promise.resolve()
      .then(() => chrome.runtime.sendMessage(msg))
      .then(
        (resp) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(resp);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      );
  });
}

function buildSessionSnapshot() {
  return {
    ...state,
    settingsVersion,
    fieldVersions: { ...fieldVersions },
    syncedVersions: { ...syncedVersions },
  };
}

async function saveCaptureState(options = false) {
  const force = typeof options === "boolean" ? options : Boolean(options && options.force);
  const critical = typeof options === "object" && options !== null && Boolean(options.critical);
  const snapshot = buildSessionSnapshot();
  let json = "";
  try {
    json = JSON.stringify(snapshot);
  } catch (e) {
    json = "";
  }
  if (!force && json && json === lastSavedSessionJson) {
    return true;
  }
  lastSavedSessionJson = json || null;
  try {
    await chrome.storage.session.set({ captureState: snapshot });
    return true;
  } catch (e) {
    lastSavedSessionJson = null;
    if (critical) {
      throw new Error("保存捕获会话状态失败：" + (e && e.message ? e.message : e));
    }
    console.warn("保存捕获会话状态失败：", e);
    return false;
  }
}

function persistLocalFields(keys) {
  if (!keys || keys.length === 0) return Promise.resolve();
  const next = storageWriteChain.then(async () => {
    const toStore = {};
    for (const key of keys) {
      toStore[key] = state[key];
    }
    try {
      await chrome.storage.local.set(toStore);
    } catch (e) {
      console.warn("写入 storage.local 失败：", e);
    }
  });
  storageWriteChain = next.catch(() => {});
  return next;
}

function serializeMute(operation) {
  const next = muteOperations.then(operation);
  muteOperations = next.catch(console.warn);
  return next;
}

function hasRetryableUnsyncedField(key) {
  if (syncedVersions[key] >= fieldVersions[key]) return false;
  const meta = liveSyncMeta[key];
  if (!meta) return true;
  if (meta.permanentFailVersion === fieldVersions[key]) return false;
  if (meta.retries >= MAX_LIVE_SYNC_RETRIES) return false;
  if (meta.nextRetryAt > 0 && Date.now() < meta.nextRetryAt) return false;
  return true;
}

function isVolumeSyncActive(captureId) {
  return Boolean(activeVolumeSync && activeVolumeSync.captureId === captureId);
}

function isPipelineSyncActive(captureId) {
  return Boolean(activePipelineSync && activePipelineSync.captureId === captureId);
}

function scheduleVolumeSync(captureId) {
  if (!captureId) return Promise.resolve({ ok: true });
  if (activeVolumeSync && activeVolumeSync.captureId === captureId) {
    return activeVolumeSync.promise;
  }
  const expectedStopEpoch = stopRequestedEpoch;
  const runner = { captureId, promise: null };
  runner.promise = runVolumeSyncLoop(captureId, expectedStopEpoch)
    .catch((e) => {
      console.warn(e);
      return { ok: false, error: String(e && e.message ? e.message : e) };
    })
    .finally(() => {
      if (activeVolumeSync === runner) {
        activeVolumeSync = null;
      }
    });
  activeVolumeSync = runner;
  return runner.promise;
}

function schedulePipelineSync(captureId) {
  if (!captureId) return Promise.resolve({ ok: true });
  if (activePipelineSync && activePipelineSync.captureId === captureId) {
    return activePipelineSync.promise;
  }
  const expectedStopEpoch = stopRequestedEpoch;
  const runner = { captureId, promise: null };
  runner.promise = runPipelineSyncLoop(captureId, expectedStopEpoch)
    .catch((e) => {
      console.warn(e);
      return { ok: false, error: String(e && e.message ? e.message : e) };
    })
    .finally(() => {
      if (activePipelineSync === runner) {
        activePipelineSync = null;
      }
    });
  activePipelineSync = runner;
  return runner.promise;
}

async function loadSettings(snapshotFieldVersions = null) {
  try {
    const got = await chrome.storage.local.get(DEFAULTS);
    const guard = snapshotFieldVersions || { ...fieldVersions };
    if (fieldVersions.port === guard.port) {
      state.port = normalizePort(got.port, DEFAULTS.port);
    }
    if (fieldVersions.playThrough === guard.playThrough) {
      state.playThrough = got.playThrough === true;
    }
    if (fieldVersions.volume === guard.volume) {
      state.volume = clampVolume(got.volume, DEFAULTS.volume);
    }
    if (fieldVersions.outputMode === guard.outputMode) {
      state.outputMode = normalizeOutputMode(got.outputMode);
    }
    if (fieldVersions.sinkId === guard.sinkId) {
      state.sinkId = normalizeSinkId(got.sinkId, DEFAULTS.sinkId);
    }
  } catch (e) {
    // 忽略存储读取失败
  }
}

function applyInternalStateFields(incoming) {
  if (!incoming || typeof incoming !== "object") return false;
  let changed = false;
  for (const key of Object.keys(incoming)) {
    if (!INTERNAL_STATUS_FIELDS.has(key)) continue;
    const val = incoming[key];
    let nextVal = val;
    if (key === "wsConnected" || key === "ttsMuted" || key === "playbackReady") {
      nextVal = Boolean(val);
    } else if (key === "status") {
      if (typeof val !== "string") continue;
      nextVal = val;
    } else if (key === "title" || key === "url" || key === "error" || key === "playbackError") {
      nextVal = val === null || val === undefined ? null : String(val);
    } else if (key === "playbackInfo") {
      nextVal = val && typeof val === "object" ? { ...val } : null;
      if (isEqualPlaybackInfo(state.playbackInfo, nextVal)) continue;
      state.playbackInfo = nextVal;
      changed = true;
      continue;
    }
    if (state[key] !== nextVal) {
      state[key] = nextVal;
      changed = true;
    }
  }
  return changed;
}

async function hasOffscreenDocument() {
  let checked = false;
  if (chrome.runtime && chrome.runtime.getContexts) {
    try {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
      });
      checked = true;
      if (Array.isArray(contexts)) {
        return { exists: contexts.length > 0, checked: true };
      }
    } catch (e) {
      // 回退到 hasDocument
    }
  }
  if (chrome.offscreen && chrome.offscreen.hasDocument) {
    try {
      const exists = Boolean(await chrome.offscreen.hasDocument());
      return { exists, checked: true };
    } catch (e2) {
      // 忽略
    }
  }
  return { exists: false, checked };
}

async function pingOffscreenWithRetry(captureId) {
  let lastError = null;
  for (let attempt = 1; attempt <= PING_MAX_ATTEMPTS; attempt += 1) {
    if (!state.capturing || state.captureId !== captureId) {
      return { stale: true };
    }
    try {
      const resp = await sendMessageWithTimeout(
        { action: "pingOffscreen", captureId },
        PING_TIMEOUT_MS
      );
      if (resp && resp.ok === true && resp.alive === true) {
        return { alive: true, resp };
      }
      if (resp && resp.ok === true && resp.alive === false) {
        return { alive: false, resp };
      }
      lastError = new Error("离屏音频文档返回无效心跳响应");
    } catch (e) {
      lastError = e;
    }
    if (attempt < PING_MAX_ATTEMPTS) {
      await delay(PING_RETRY_DELAY_MS);
    }
  }
  return { alive: false, unresponsive: true, error: lastError };
}

async function verifyOffscreenLiveness() {
  if (!state.capturing || !state.captureId) return true;
  const expectedCaptureId = state.captureId;
  const entryStopEpoch = stopRequestedEpoch;
  const docStatus = await hasOffscreenDocument();
  if (!state.capturing || state.captureId !== expectedCaptureId || stopRequestedEpoch !== entryStopEpoch) {
    return false;
  }

  // 确认文档不存在时才可直接清理；无响应但文档仍存在时必须走完整 stopCapture 关闭文档
  if (docStatus.checked && !docStatus.exists) {
    await stopCapture("idle", null, { skipStopStream: true, docConfirmedGone: true });
    return false;
  }

  const ping = await pingOffscreenWithRetry(expectedCaptureId);
  if (
    ping.stale ||
    !state.capturing ||
    state.captureId !== expectedCaptureId ||
    stopRequestedEpoch !== entryStopEpoch
  ) {
    return false;
  }

  if (ping.alive) {
    if (ping.resp.state && typeof ping.resp.state === "object") {
      const changed = applyInternalStateFields(ping.resp.state);
      if (state.status === "stopped" || state.status === "error") {
        await stopCapture(state.status, state.error);
        return false;
      }
      if (changed) {
        await saveCaptureState();
      }
    }
    // 退避重试未同步设置：音量与管线双通道独立串行，按字段退避且受最大重试次数限制
    if (!isStartInFlight() && stopRequestedEpoch === entryStopEpoch) {
      let triggered = false;
      if (hasRetryableUnsyncedField("volume") && !isVolumeSyncActive(expectedCaptureId)) {
        scheduleVolumeSync(expectedCaptureId).catch(() => {});
        triggered = true;
      }
      if (
        PIPELINE_LIVE_KEYS.some((k) => hasRetryableUnsyncedField(k)) &&
        !isPipelineSyncActive(expectedCaptureId)
      ) {
        schedulePipelineSync(expectedCaptureId).catch(() => {});
        triggered = true;
      }
      if (triggered) {
        // 让出微任务队列，确保即时失败重试的 sendMessage 已发出（不阻塞慢超时或 stop）
        await Promise.resolve();
        await Promise.resolve();
      }
    }
    return true;
  }

  // 文档可能仍存活或无响应：执行完整停止流程（stopStream + closeDocument），绝不在未确认关闭前宣称 idle
  await stopCapture(
    "error",
    ping.unresponsive
      ? "离屏音频进程无响应，已尝试停止捕获"
      : "离屏音频会话已失效，已停止捕获"
  );
  return false;
}

async function cleanupOrphanedOffscreenOnWake() {
  const docStatus = await hasOffscreenDocument();
  if (!docStatus.exists) return;
  // session 状态丢失或未能写入，但离屏文档仍存活：主动关闭以防止隐蔽后台采集
  try {
    await chrome.offscreen.closeDocument();
  } catch (e) {
    const recheck = await hasOffscreenDocument();
    if (!recheck.checked || recheck.exists) {
      state.status = "error";
      state.error =
        "检测到残留的离屏音频文档且关闭失败（" +
        (e && e.message ? e.message : e) +
        "），请重试停止或重载扩展";
      await saveCaptureState(true);
      return;
    }
  }
  // 尽量恢复归属于本扩展的残留静音标签页
  if (chrome.tabs && typeof chrome.tabs.query === "function") {
    await serializeMute(async () => {
      try {
        const tabs = await chrome.tabs.query({});
        if (Array.isArray(tabs)) {
          for (const tab of tabs) {
            if (
              tab &&
              typeof tab.id === "number" &&
              tab.mutedInfo &&
              tab.mutedInfo.muted === true &&
              tab.mutedInfo.extensionId === chrome.runtime.id
            ) {
              try {
                await chrome.tabs.update(tab.id, { muted: false });
              } catch (e) {
                if (!isTabGoneError(e)) {
                  addPendingMuteRestore(tab.id, false);
                }
              }
            }
          }
        }
      } catch (e) {
        console.warn("清理孤立静音标签页失败：", e);
      }
    });
  }
  await saveCaptureState(true);
}

// MV3 Service Worker 唤醒恢复：还原 session 状态并校验离屏文档存活
const initPromise = (async () => {
  try {
    const { captureState } = await chrome.storage.session.get("captureState");
    if (captureState && typeof captureState === "object") {
      const allowedRestoreKeys = [
        "capturing",
        "tabId",
        "title",
        "url",
        "status",
        "wsConnected",
        "port",
        "error",
        "playThrough",
        "volume",
        "outputMode",
        "sinkId",
        "playbackReady",
        "playbackError",
        "playbackInfo",
        "prevMuted",
        "mutedByUs",
        "ttsMuted",
        "ttsMutedTabByUs",
        "captureId",
        "pendingMuteRestores",
      ];
      for (const key of allowedRestoreKeys) {
        if (Object.prototype.hasOwnProperty.call(captureState, key)) {
          state[key] = captureState[key];
        }
      }
      state.port = normalizePort(state.port, DEFAULTS.port);
      state.playThrough = state.playThrough === true;
      state.volume = clampVolume(state.volume, DEFAULTS.volume);
      state.outputMode = normalizeOutputMode(state.outputMode);
      state.sinkId = normalizeSinkId(state.sinkId, DEFAULTS.sinkId);
      state.pendingMuteRestores = Array.isArray(state.pendingMuteRestores)
        ? state.pendingMuteRestores.filter((e) => e && typeof e.tabId === "number")
        : [];
      if (typeof captureState.settingsVersion === "number" && Number.isFinite(captureState.settingsVersion)) {
        settingsVersion = Math.max(settingsVersion, captureState.settingsVersion);
      }
      if (captureState.fieldVersions && typeof captureState.fieldVersions === "object") {
        for (const key of SETTING_KEYS) {
          const v = Number(captureState.fieldVersions[key]);
          if (Number.isFinite(v) && v >= 0) fieldVersions[key] = v;
        }
      }
      if (captureState.syncedVersions && typeof captureState.syncedVersions === "object") {
        for (const key of Object.keys(syncedVersions)) {
          const v = Number(captureState.syncedVersions[key]);
          if (Number.isFinite(v) && v >= 0) syncedVersions[key] = v;
        }
      }
      try {
        lastSavedSessionJson = JSON.stringify(buildSessionSnapshot());
      } catch (e) {
        lastSavedSessionJson = null;
      }
    }
  } catch (e) {
    console.warn("恢复 session 状态失败：", e);
  }

  if (state.capturing) {
    await verifyOffscreenLiveness();
  } else {
    await loadSettings();
    await cleanupOrphanedOffscreenOnWake();
  }
  if (state.pendingMuteRestores.length > 0) {
    await drainPendingMuteRestores();
  }
  initDone = true;
})();

let operations = initPromise.catch(console.warn);

function serialize(operation) {
  const next = operations.then(operation);
  operations = next.catch(console.warn);
  return next;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.action === "start") {
    // 需在 initPromise 还原 session fieldVersions 之后抓取快照，避免冷启动时误用全 0 版本号丢弃启动参数
    const entryStopEpoch = stopRequestedEpoch;
    startInFlightCount += 1;
    let startTask;
    if (initDone) {
      const entryFieldVersions = { ...fieldVersions };
      state.status = "starting";
      state.error = null;
      startTask = () =>
        startCapture(
          msg.tabId,
          msg.port,
          msg.playThrough,
          msg.volume,
          msg.outputMode,
          msg.sinkId,
          entryFieldVersions,
          entryStopEpoch
        );
    } else {
      let entryFieldVersions = null;
      const snapshotReady = initPromise.then(() => {
        entryFieldVersions = { ...fieldVersions };
      });
      startTask = async () => {
        await snapshotReady;
        return startCapture(
          msg.tabId,
          msg.port,
          msg.playThrough,
          msg.volume,
          msg.outputMode,
          msg.sinkId,
          entryFieldVersions,
          entryStopEpoch
        );
      };
    }
    serialize(startTask)
      .then(() => sendResponse({ ok: true }))
      .catch((e) =>
        sendResponse({
          ok: false,
          cancelled: isStartCancelledError(e),
          error: String(e && e.message ? e.message : e),
        })
      );
    return true;
  }

  if (msg.action === "stop") {
    // 同步递增 stopRequestedEpoch 并立即取消阻塞中的启动等待，避免 stop 被卡住的启动或回放同步阻塞
    stopRequestedEpoch += 1;
    resetLiveSyncMeta();
    cancelInFlightStartWaits();
    serialize(() => stopCapture("idle", null))
      .then((res) => {
        if (res && res.ok === false) {
          sendResponse({ ok: false, error: res.error || "停止捕获失败" });
        } else {
          sendResponse({ ok: true });
        }
      })
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true;
  }

  if (msg.action === "status") {
    if (isStartInFlight()) {
      sendResponse({ ...state, status: "starting" });
      return false;
    }
    serialize(async () => {
      if (state.pendingMuteRestores.length > 0) {
        await drainPendingMuteRestores();
      }
      if (state.capturing) {
        await verifyOffscreenLiveness();
      }
      return { ...state };
    })
      .then((snapshot) => sendResponse(snapshot))
      .catch(() => sendResponse({ ...state }));
    return true;
  }

  if (msg.action === "updateSettings") {
    const persist = msg.persist !== false;
    // 先等待初始化完成，但不再把实时下发阻塞在慢 storage.local.set 或旧 setSinkId 确认后面
    initPromise
      .then(() => updateSettings(msg.patch, persist))
      .then((res) => {
        if (res && res.ok === false) {
          sendResponse({ ok: false, error: res.error, state: res.state });
        } else {
          sendResponse({ ok: true, state: res && res.state ? res.state : res });
        }
      })
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true;
  }

  if (msg.action === "ttsMute") {
    serialize(async () => {
      if (!state.capturing || !msg.captureId || msg.captureId !== state.captureId) return;
      await setTtsMute(!!msg.muted, msg.captureId);
    })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.action === "internalStatus") {
    serialize(async () => {
      if (!state.capturing || !msg.captureId || msg.captureId !== state.captureId) return;
      const changed = applyInternalStateFields(msg.state);
      if (state.status === "stopped" || state.status === "error") {
        await stopCapture(state.status, state.error);
      } else if (changed) {
        await saveCaptureState();
      }
    })
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  serialize(async () => {
    if (state.tabId === tabId) await stopCapture("idle", null);
  });
});

// 页面跳转会让捕获流结束；若我们曾主动静音该标签页，务必恢复，避免"无声"遗留
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;
  serialize(async () => {
    if (state.tabId === tabId) await stopCapture("idle", null);
  });
});

async function updateSettings(rawPatch, persist = true) {
  const patch = normalizePatch(rawPatch);
  // 捕获期间禁止修改 WS 端口，避免显示与实际重连端口不一致
  if ((state.capturing || isStartInFlight()) && Object.prototype.hasOwnProperty.call(patch, "port")) {
    delete patch.port;
    if (Object.keys(patch).length === 0) {
      return { ok: false, error: "捕获期间无法修改端口，请先停止捕获", state: { ...state } };
    }
  }
  const changedKeys = Object.keys(patch);
  if (changedKeys.length > 0) {
    settingsVersion += 1;
    for (const key of changedKeys) {
      state[key] = patch[key];
      fieldVersions[key] = settingsVersion;
      resetLiveSyncMeta(key);
    }
  }

  // 立即并发触发存储写入与离屏实时消息下发，绝不让延迟的 storage.local.set / session.set 阻塞 sinkId/模式切换
  const storagePromise = persist && changedKeys.length > 0 ? persistLocalFields(changedKeys) : Promise.resolve();

  let syncResult = { ok: true };
  let sessionPromise = Promise.resolve();
  const activeCaptureId = state.capturing ? state.captureId : null;
  if (activeCaptureId && !isStartInFlight()) {
    sessionPromise = saveCaptureState();
    const waitPromises = [];
    const touchesVolume = changedKeys.includes("volume");
    const touchesPipeline = changedKeys.some((k) => PIPELINE_LIVE_KEYS.includes(k));
    if (touchesVolume) {
      waitPromises.push(scheduleVolumeSync(activeCaptureId));
    }
    if (touchesPipeline) {
      waitPromises.push(schedulePipelineSync(activeCaptureId));
    }
    if (waitPromises.length > 0) {
      const results = await Promise.all(waitPromises);
      const firstFail = results.find((r) => r && r.ok === false);
      syncResult = firstFail || { ok: true };
    }
  }

  await Promise.all([storagePromise, sessionPromise]);
  if (persist || syncResult.ok === false) {
    await saveCaptureState();
  }
  if (syncResult && syncResult.ok === false) {
    return { ok: false, error: syncResult.error, state: { ...state } };
  }
  return { ok: true, state: { ...state } };
}

function recordFieldSyncOutcome(field, targetVersion, res, defaultErr) {
  if (res && res.ok === true) {
    const advanced = targetVersion > syncedVersions[field];
    if (advanced) {
      syncedVersions[field] = targetVersion;
    }
    resetLiveSyncMeta(field);
    return { ok: true, stateChanged: advanced, error: null };
  }
  if (res && res.cancelled === true) {
    return { ok: true, cancelled: true, stateChanged: false, error: null };
  }
  const errMsg = (res && res.error) || defaultErr;
  const meta = liveSyncMeta[field];
  if (res && res.retryable === false) {
    meta.permanentFailVersion = targetVersion;
    meta.retries = MAX_LIVE_SYNC_RETRIES;
    meta.nextRetryAt = 0;
  } else {
    meta.retries += 1;
    if (/超时|timeout/i.test(errMsg) || meta.retries >= 2) {
      meta.nextRetryAt = Date.now() + LIVE_SYNC_RETRY_BACKOFF_MS;
    } else {
      meta.nextRetryAt = 0;
    }
  }
  return { ok: false, stateChanged: false, error: errMsg };
}

async function runVolumeSyncLoop(captureId, expectedStopEpoch = stopRequestedEpoch) {
  let attemptedVersion = -1;
  let lastError = null;
  let stateChanged = false;

  while (
    state.capturing &&
    state.captureId === captureId &&
    !isStartInFlight() &&
    stopRequestedEpoch === expectedStopEpoch &&
    syncedVersions.volume !== fieldVersions.volume &&
    attemptedVersion !== fieldVersions.volume &&
    hasRetryableUnsyncedField("volume")
  ) {
    const targetVersion = fieldVersions.volume;
    const targetValue = state.volume;
    attemptedVersion = targetVersion;
    let res;
    try {
      res = await sendMessageWithTimeout(
        { action: "setVolume", captureId, volume: targetValue },
        CONTROL_TIMEOUT_MS
      );
    } catch (e) {
      res = { ok: false, retryable: true, error: String((e && e.message) || e) };
    }
    if (state.captureId !== captureId || stopRequestedEpoch !== expectedStopEpoch) {
      return { ok: true };
    }
    const outcome = recordFieldSyncOutcome("volume", targetVersion, res, "同步音量失败");
    if (outcome.stateChanged) stateChanged = true;
    if (outcome.ok) {
      lastError = null;
    } else {
      lastError = outcome.error;
    }
  }

  if (stateChanged || lastError) {
    await saveCaptureState();
  }
  if (lastError) {
    return { ok: false, error: lastError };
  }
  return { ok: true };
}

async function runPipelineSyncLoop(captureId, expectedStopEpoch = stopRequestedEpoch) {
  const attemptedVersions = {
    playThrough: -1,
    outputMode: -1,
    sinkId: -1,
  };
  const fieldErrors = {};
  let stateChanged = false;

  while (
    state.capturing &&
    state.captureId === captureId &&
    !isStartInFlight() &&
    stopRequestedEpoch === expectedStopEpoch
  ) {
    if (
      syncedVersions.playThrough !== fieldVersions.playThrough &&
      attemptedVersions.playThrough !== fieldVersions.playThrough &&
      hasRetryableUnsyncedField("playThrough")
    ) {
      const targetVersion = fieldVersions.playThrough;
      const targetValue = state.playThrough;
      attemptedVersions.playThrough = targetVersion;
      const res = await applyPlayThroughChange(targetValue, captureId, expectedStopEpoch);
      if (state.captureId !== captureId || stopRequestedEpoch !== expectedStopEpoch) return { ok: true };
      const outcome = recordFieldSyncOutcome("playThrough", targetVersion, res, "同步回放开关失败");
      if (outcome.stateChanged) stateChanged = true;
      if (outcome.ok) {
        delete fieldErrors.playThrough;
      } else {
        fieldErrors.playThrough = outcome.error;
      }
      continue;
    }
    if (
      syncedVersions.outputMode !== fieldVersions.outputMode &&
      attemptedVersions.outputMode !== fieldVersions.outputMode &&
      hasRetryableUnsyncedField("outputMode")
    ) {
      const targetVersion = fieldVersions.outputMode;
      const targetValue = state.outputMode;
      attemptedVersions.outputMode = targetVersion;
      let res;
      try {
        res = await sendMessageWithTimeout(
          { action: "setOutputMode", captureId, outputMode: targetValue },
          CONTROL_TIMEOUT_MS
        );
      } catch (e) {
        res = { ok: false, retryable: true, error: String((e && e.message) || e) };
      }
      if (state.captureId !== captureId || stopRequestedEpoch !== expectedStopEpoch) return { ok: true };
      const outcome = recordFieldSyncOutcome("outputMode", targetVersion, res, "同步输出模式失败");
      if (outcome.stateChanged) stateChanged = true;
      if (outcome.ok) {
        delete fieldErrors.outputMode;
      } else {
        fieldErrors.outputMode = outcome.error;
      }
      continue;
    }
    if (
      syncedVersions.sinkId !== fieldVersions.sinkId &&
      attemptedVersions.sinkId !== fieldVersions.sinkId &&
      hasRetryableUnsyncedField("sinkId")
    ) {
      const targetVersion = fieldVersions.sinkId;
      const targetValue = state.sinkId;
      attemptedVersions.sinkId = targetVersion;
      let res;
      try {
        res = await sendMessageWithTimeout(
          { action: "setSinkId", captureId, sinkId: targetValue },
          CONTROL_TIMEOUT_MS
        );
      } catch (e) {
        res = { ok: false, retryable: true, error: String((e && e.message) || e) };
      }
      if (state.captureId !== captureId || stopRequestedEpoch !== expectedStopEpoch) return { ok: true };
      const outcome = recordFieldSyncOutcome("sinkId", targetVersion, res, "同步输出设备失败");
      if (outcome.stateChanged) stateChanged = true;
      if (outcome.ok) {
        delete fieldErrors.sinkId;
      } else {
        fieldErrors.sinkId = outcome.error;
      }
      continue;
    }
    break;
  }

  const remainingError =
    fieldErrors.playThrough || fieldErrors.outputMode || fieldErrors.sinkId || null;
  if (stateChanged || remainingError) {
    await saveCaptureState();
  }
  if (remainingError) {
    return { ok: false, error: remainingError };
  }
  return { ok: true };
}

function isTabGoneError(err) {
  const msg = String((err && err.message) || err || "");
  return /no tab with id|cannot find tab|tab.*closed/i.test(msg);
}

async function applyPlayThroughChange(playThrough, captureId, expectedStopEpoch = stopRequestedEpoch) {
  if (
    !state.capturing ||
    state.captureId !== captureId ||
    state.playThrough !== playThrough ||
    stopRequestedEpoch !== expectedStopEpoch
  ) {
    return { ok: true };
  }

  // 先由离屏文档确认回放开关切换完成，再调整标签页静音归属：
  // - 关闭回放时，确保离屏已停播再解除标签页静音，避免双声回音；
  // - 开启回放时，确保离屏回放成功再静音标签页，避免回放失败导致完全无声。
  let resp;
  try {
    resp = await sendMessageWithTimeout(
      { action: "setPlayThrough", captureId, playThrough },
      CONTROL_TIMEOUT_MS
    );
  } catch (e) {
    return { ok: false, retryable: true, error: String((e && e.message) || e) };
  }

  if (
    !state.capturing ||
    state.captureId !== captureId ||
    state.playThrough !== playThrough ||
    stopRequestedEpoch !== expectedStopEpoch
  ) {
    return { ok: true };
  }

  if (!resp || resp.ok !== true) {
    return {
      ok: false,
      cancelled: Boolean(resp && resp.cancelled === true),
      retryable: resp ? resp.retryable !== false : true,
      error: (resp && resp.error) || "离屏文档未确认回放开关切换",
    };
  }

  await serializeMute(async () => {
    const targetTabId = state.tabId;
    if (
      !state.capturing ||
      state.captureId !== captureId ||
      targetTabId === null ||
      stopRequestedEpoch !== expectedStopEpoch
    ) {
      return;
    }
    if (state.playThrough !== playThrough) return;

    if (playThrough) {
      if (state.ttsMutedTabByUs) {
        state.ttsMutedTabByUs = false;
        state.mutedByUs = true;
      } else if (!state.mutedByUs) {
        const tab = await chrome.tabs.get(targetTabId).catch(() => null);
        if (
          !state.capturing ||
          state.captureId !== captureId ||
          state.tabId !== targetTabId ||
          stopRequestedEpoch !== expectedStopEpoch
        ) {
          return;
        }
        if (state.playThrough !== playThrough) return;
        if (tab) {
          state.prevMuted = !!tab.mutedInfo?.muted;
          if (!state.prevMuted) {
            state.mutedByUs = true;
            await saveCaptureState();
            try {
              await chrome.tabs.update(targetTabId, { muted: true });
            } catch (e) {
              if (state.captureId === captureId && state.tabId === targetTabId) {
                state.mutedByUs = false;
                await saveCaptureState();
              }
            }
          }
        }
      }
    } else {
      if (state.ttsMuted) {
        if (state.mutedByUs) {
          state.mutedByUs = false;
          state.ttsMutedTabByUs = true;
        } else if (!state.ttsMutedTabByUs) {
          const tab = await chrome.tabs.get(targetTabId).catch(() => null);
          if (
            !state.capturing ||
            state.captureId !== captureId ||
            state.tabId !== targetTabId ||
            stopRequestedEpoch !== expectedStopEpoch
          ) {
            return;
          }
          if (state.playThrough !== playThrough) return;
          if (tab) {
            state.prevMuted = !!tab.mutedInfo?.muted;
            if (!state.prevMuted) {
              state.ttsMutedTabByUs = true;
              await saveCaptureState();
              try {
                await chrome.tabs.update(targetTabId, { muted: true });
              } catch (e) {
                if (state.captureId === captureId && state.tabId === targetTabId) {
                  state.ttsMutedTabByUs = false;
                  await saveCaptureState();
                }
              }
            }
          }
        }
      } else {
        await restoreTabMuteUnsafe(captureId, targetTabId);
      }
    }

    if (!state.capturing || state.captureId !== captureId) return;
    await saveCaptureState();
  });

  return { ok: true, degraded: Boolean(resp.degraded) };
}

async function setTtsMute(muted, captureId) {
  await serializeMute(async () => {
    const targetTabId = state.tabId;
    if (!state.capturing || state.captureId !== captureId) return;
    state.ttsMuted = muted;

    if (!state.playThrough && targetTabId !== null) {
      if (muted && !state.ttsMutedTabByUs && !state.mutedByUs) {
        const tab = await chrome.tabs.get(targetTabId).catch(() => null);
        if (!state.capturing || state.captureId !== captureId || state.tabId !== targetTabId) return;
        if (state.playThrough || !state.ttsMuted) {
          await saveCaptureState();
          return;
        }
        if (tab) {
          state.prevMuted = !!tab.mutedInfo?.muted;
          if (!state.prevMuted) {
            state.ttsMutedTabByUs = true;
            await saveCaptureState();
            try {
              await chrome.tabs.update(targetTabId, { muted: true });
            } catch (e) {
              if (state.captureId === captureId && state.tabId === targetTabId) {
                state.ttsMutedTabByUs = false;
              }
            }
          }
        }
      } else if (!muted && state.ttsMutedTabByUs) {
        await restoreTabMuteUnsafe(captureId, targetTabId);
      }
    }
    if (state.captureId === captureId) {
      await saveCaptureState();
    }
  });
}

async function restoreTabMuteUnsafe(targetCaptureId, targetTabId) {
  if (targetTabId === null || !(state.mutedByUs || state.ttsMutedTabByUs)) return true;
  if (targetCaptureId !== null && state.captureId !== targetCaptureId) return false;

  let tab = null;
  try {
    tab = await chrome.tabs.get(targetTabId);
  } catch (e) {
    if (targetCaptureId !== null && state.captureId !== targetCaptureId) return false;
    if (isTabGoneError(e)) {
      state.mutedByUs = false;
      state.ttsMutedTabByUs = false;
      return true;
    }
    return false;
  }

  if (targetCaptureId !== null && state.captureId !== targetCaptureId) return false;
  if (!tab) {
    state.mutedByUs = false;
    state.ttsMutedTabByUs = false;
    return true;
  }

  if (tab.mutedInfo?.extensionId === chrome.runtime.id) {
    try {
      await chrome.tabs.update(targetTabId, { muted: state.prevMuted });
    } catch (e) {
      if (isTabGoneError(e)) {
        state.mutedByUs = false;
        state.ttsMutedTabByUs = false;
        return true;
      }
      // 恢复失败时保留归属标志，避免永久遗留静音
      console.warn("恢复标签页静音状态失败：", e);
      return false;
    }
  }

  if (targetCaptureId !== null && state.captureId !== targetCaptureId) return false;
  state.mutedByUs = false;
  state.ttsMutedTabByUs = false;
  return true;
}

function restoreTabMute(targetCaptureId = state.captureId, targetTabId = state.tabId) {
  return serializeMute(() => restoreTabMuteUnsafe(targetCaptureId, targetTabId));
}

function addPendingMuteRestore(tabId, prevMuted) {
  if (typeof tabId !== "number") return;
  const exists = state.pendingMuteRestores.some((entry) => entry && entry.tabId === tabId);
  if (!exists) {
    state.pendingMuteRestores.push({ tabId, prevMuted: !!prevMuted });
  }
}

function drainPendingMuteRestores() {
  return serializeMute(async () => {
    if (!Array.isArray(state.pendingMuteRestores) || state.pendingMuteRestores.length === 0) {
      return true;
    }
    const remaining = [];
    let changed = false;
    for (const entry of state.pendingMuteRestores) {
      if (!entry || typeof entry.tabId !== "number") {
        changed = true;
        continue;
      }
      if (state.capturing && state.tabId === entry.tabId) {
        remaining.push(entry);
        continue;
      }
      let tab = null;
      try {
        tab = await chrome.tabs.get(entry.tabId);
      } catch (e) {
        if (isTabGoneError(e)) {
          changed = true;
        } else {
          remaining.push(entry);
        }
        continue;
      }
      if (!tab) {
        changed = true;
        continue;
      }
      if (tab.mutedInfo?.extensionId === chrome.runtime.id) {
        try {
          await chrome.tabs.update(entry.tabId, { muted: !!entry.prevMuted });
          changed = true;
        } catch (e) {
          if (isTabGoneError(e)) {
            changed = true;
          } else {
            remaining.push(entry);
          }
        }
      } else {
        changed = true;
      }
    }
    state.pendingMuteRestores = remaining;
    if (changed) {
      if (remaining.length === 0 && !state.capturing) {
        state.mutedByUs = false;
        state.ttsMutedTabByUs = false;
      }
      await saveCaptureState(true);
    }
    return remaining.length === 0;
  });
}

async function startCapture(
  tabId,
  port,
  playThrough,
  volume,
  outputMode,
  sinkId,
  entryFieldVersions = null,
  entryStopEpoch = stopRequestedEpoch
) {
  const startFieldVersions = entryFieldVersions ? { ...entryFieldVersions } : { ...fieldVersions };
  try {
    assertStartNotCancelled(entryStopEpoch);
    state.status = "starting";
    state.error = null;

    if (state.capturing || state.captureId || state.mutedByUs || state.ttsMutedTabByUs) {
      const stopRes = await stopCapture("idle", null);
      if (stopRes && stopRes.ok === false) {
        throw new Error(stopRes.error || "无法清理上一轮捕获会话");
      }
      assertStartNotCancelled(entryStopEpoch);
    }

    await loadSettings(startFieldVersions);
    assertStartNotCancelled(entryStopEpoch);

    if (port !== undefined && fieldVersions.port === startFieldVersions.port) {
      state.port = normalizePort(port, state.port);
    }
    if (playThrough !== undefined && fieldVersions.playThrough === startFieldVersions.playThrough) {
      state.playThrough = playThrough !== false;
    }
    if (volume !== undefined && fieldVersions.volume === startFieldVersions.volume) {
      state.volume = clampVolume(volume, state.volume);
    }
    if (outputMode !== undefined && fieldVersions.outputMode === startFieldVersions.outputMode) {
      state.outputMode = normalizeOutputMode(outputMode);
    }
    if (sinkId !== undefined && fieldVersions.sinkId === startFieldVersions.sinkId) {
      state.sinkId = normalizeSinkId(sinkId, state.sinkId);
    }

    if (!chrome.tabCapture || !chrome.tabCapture.getMediaStreamId) {
      throw new Error("当前 Edge 版本不支持 tabCapture，请升级 Edge 后重试");
    }

    let streamId = null;
    try {
      streamId = await awaitCancellableStart(
        chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }),
        entryStopEpoch
      );
    } catch (e) {
      if (isStartCancelledError(e)) throw e;
      throw new Error(
        "获取标签页音频流失败（" +
          (e.message || e) +
          "）。请先切换到目标标签页，点击浏览器工具栏的扩展图标后再点开始捕获。"
      );
    }
    assertStartNotCancelled(entryStopEpoch);
    if (!streamId) {
      throw new Error("Edge 未返回音频流 ID（可能该标签页尚未产生音频）");
    }

    const tab = await chrome.tabs.get(tabId);
    assertStartNotCancelled(entryStopEpoch);

    const captureId = crypto.randomUUID();
    resetLiveSyncMeta();
    Object.assign(state, {
      capturing: true,
      tabId,
      title: tab.title || "",
      url: tab.url || "",
      status: "starting",
      wsConnected: false,
      error: null,
      playbackReady: false,
      playbackError: null,
      playbackInfo: null,
      prevMuted: !!(tab.mutedInfo && tab.mutedInfo.muted),
      mutedByUs: false,
      ttsMuted: false,
      ttsMutedTabByUs: false,
      captureId,
    });

    // H1: 在创建离屏文档或静音标签页之前强制持久化关键会话状态；写入失败则中止启动
    await saveCaptureState({ force: true, critical: true });
    assertStartNotCancelled(entryStopEpoch);

    const offscreenPromise = ensureOffscreen();
    offscreenPromise.then(
      () => {
        if (stopRequestedEpoch !== entryStopEpoch && !state.capturing) {
          chrome.offscreen.closeDocument().catch(() => {});
        }
      },
      () => {}
    );
    await awaitCancellableStart(offscreenPromise, entryStopEpoch);
    assertStartNotCancelled(entryStopEpoch);

    // 仅持久化启动期间未被用户新操作覆盖的字段
    const settingsToPersist = {};
    for (const key of SETTING_KEYS) {
      if (fieldVersions[key] === startFieldVersions[key]) {
        settingsToPersist[key] = state[key];
      }
    }
    if (Object.keys(settingsToPersist).length > 0) {
      try {
        await chrome.storage.local.set(settingsToPersist);
      } catch (e) {
        console.warn("持久化启动配置失败：", e);
      }
    }
    assertStartNotCancelled(entryStopEpoch);

    const sentPlayThrough = state.playThrough;
    const sentVolume = state.volume;
    const sentOutputMode = state.outputMode;
    const sentSinkId = state.sinkId;
    syncedVersions.playThrough = fieldVersions.playThrough;
    syncedVersions.volume = fieldVersions.volume;
    syncedVersions.outputMode = fieldVersions.outputMode;
    syncedVersions.sinkId = fieldVersions.sinkId;

    if (sentPlayThrough && !state.prevMuted) {
      await serializeMute(async () => {
        if (
          !state.capturing ||
          state.captureId !== captureId ||
          state.tabId !== tabId ||
          stopRequestedEpoch !== entryStopEpoch
        ) {
          return;
        }
        state.mutedByUs = true;
        try {
          await saveCaptureState({ force: true, critical: true });
        } catch (e) {
          state.mutedByUs = false;
          throw e;
        }
        if (stopRequestedEpoch !== entryStopEpoch) {
          state.mutedByUs = false;
          throw createStartCancelledError();
        }
        try {
          await chrome.tabs.update(tabId, { muted: true });
        } catch (e) {
          if (state.captureId === captureId && state.tabId === tabId) {
            state.mutedByUs = false;
            await saveCaptureState();
          }
          throw e;
        }
      });
      assertStartNotCancelled(entryStopEpoch);
    }

    await saveCaptureState({ critical: true });
    assertStartNotCancelled(entryStopEpoch);

    let cancelStartStream = null;
    const startStreamPromise = sendMessageWithTimeout(
      {
        action: "startStream",
        streamId,
        tabId,
        captureId,
        title: state.title,
        url: state.url,
        port: state.port,
        playThrough: sentPlayThrough,
        volume: sentVolume,
        outputMode: sentOutputMode,
        sinkId: sentSinkId,
      },
      START_STREAM_TIMEOUT_MS,
      (fn) => {
        cancelStartStream = fn;
      }
    );
    const startResp = await awaitCancellableStart(
      startStreamPromise,
      entryStopEpoch,
      () => {
        if (cancelStartStream) cancelStartStream();
      }
    );
    assertStartNotCancelled(entryStopEpoch);

    if (!startResp || startResp.ok !== true) {
      throw new Error(startResp && startResp.error ? startResp.error : "离屏音频文档未能确认启动");
    }

    // 启动确认后立即主动同步运行状态，防止首次 internalStatus 丢失导致长期停留在 starting
    if (state.capturing && state.captureId === captureId && stopRequestedEpoch === entryStopEpoch) {
      try {
        let cancelPing = null;
        const pingResp = await awaitCancellableStart(
          sendMessageWithTimeout({ action: "pingOffscreen", captureId }, PING_TIMEOUT_MS, (fn) => {
            cancelPing = fn;
          }),
          entryStopEpoch,
          () => {
            if (cancelPing) cancelPing();
          }
        );
        if (
          pingResp &&
          pingResp.ok === true &&
          pingResp.alive === true &&
          pingResp.state &&
          state.captureId === captureId &&
          stopRequestedEpoch === entryStopEpoch
        ) {
          applyInternalStateFields(pingResp.state);
          await saveCaptureState();
        }
      } catch (e) {
        if (isStartCancelledError(e)) throw e;
        // 后续 status 轮询会再次校验存活
      }
    }

    assertStartNotCancelled(entryStopEpoch);
    startInFlightCount = Math.max(0, startInFlightCount - 1);
    if (
      state.capturing &&
      state.captureId === captureId &&
      !isStartInFlight() &&
      stopRequestedEpoch === entryStopEpoch
    ) {
      if (hasRetryableUnsyncedField("volume")) {
        scheduleVolumeSync(captureId).catch(() => {});
      }
      if (PIPELINE_LIVE_KEYS.some((k) => hasRetryableUnsyncedField(k))) {
        schedulePipelineSync(captureId).catch(() => {});
      }
    }
  } catch (e) {
    startInFlightCount = Math.max(0, startInFlightCount - 1);
    if (isStartCancelledError(e)) {
      await stopCapture("idle", null);
    } else {
      await stopCapture("error", String(e && e.message ? e.message : e));
    }
    throw e;
  }
}

async function stopCapture(status = "idle", error = null, options = {}) {
  const { skipStopStream = false, docConfirmedGone = false } = options;
  const prevCaptureId = state.captureId;
  const prevTabId = state.tabId;
  state.ttsMuted = false;

  if (prevCaptureId && !skipStopStream && !docConfirmedGone) {
    try {
      await sendMessageWithTimeout(
        { action: "stopStream", captureId: prevCaptureId },
        STOP_STREAM_TIMEOUT_MS
      );
    } catch (e) {
      // 文档可能正在退出或无响应，继续执行 closeDocument
    }
  }

  let closed = docConfirmedGone;
  if (!closed && !prevCaptureId) {
    const preCheck = await hasOffscreenDocument();
    if (preCheck.checked && !preCheck.exists) {
      closed = true;
    }
  }
  if (!closed) {
    try {
      await chrome.offscreen.closeDocument();
      closed = true;
    } catch (e) {
      const check = await hasOffscreenDocument();
      if (check.checked && !check.exists) {
        closed = true;
      } else {
        // 文档仍存在且关闭失败：禁止清除 captureId 或宣称 idle，保持可恢复错误状态
        const closeErr =
          "无法关闭离屏音频文档（" + (e && e.message ? e.message : e) + "），请重试停止或重载扩展";
        state.status = "error";
        state.error = error ? error + "；" + closeErr : closeErr;
        await saveCaptureState(true);
        return { ok: false, error: state.error };
      }
    }
  }

  const hadMuteOwnership = state.mutedByUs || state.ttsMutedTabByUs;
  const savedPrevMuted = state.prevMuted;
  const restored = await restoreTabMute(prevCaptureId, prevTabId);
  if (!restored && hadMuteOwnership && typeof prevTabId === "number") {
    addPendingMuteRestore(prevTabId, savedPrevMuted);
  }
  Object.assign(state, {
    capturing: false,
    tabId: null,
    title: null,
    url: null,
    status,
    error,
    wsConnected: false,
    playbackReady: false,
    playbackError: null,
    playbackInfo: null,
    prevMuted: false,
    ttsMuted: false,
    captureId: null,
  });
  if (restored) {
    state.mutedByUs = false;
    state.ttsMutedTabByUs = false;
  }
  syncedVersions.playThrough = fieldVersions.playThrough;
  syncedVersions.volume = fieldVersions.volume;
  syncedVersions.outputMode = fieldVersions.outputMode;
  syncedVersions.sinkId = fieldVersions.sinkId;
  resetLiveSyncMeta();
  await saveCaptureState(true);
  if (restored && state.pendingMuteRestores.length > 0) {
    await drainPendingMuteRestores();
  }
  return { ok: true };
}

async function ensureOffscreen() {
  const docStatus = await hasOffscreenDocument();
  if (docStatus.exists) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA", "AUDIO_PLAYBACK"],
    justification: "捕获所选标签页音频并以 PCM 推送到本机 LiveTranslate，同时回放到输出设备",
  });
}
