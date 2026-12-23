// LiveTranslate Edge Tab Audio — offscreen document
// getUserMedia(tab) -> AudioWorklet(16kHz mono, audio thread) -> WebSocket(ws://127.0.0.1:PORT)
// Optional playback: ctxPlay(latencyHint: "balanced") -> gain(0-150%) -> transparent bypass (<=100%)
//   or 2x oversampled soft-clipper (>100%) -> Web Audio (default) / media element (compat)

const MAX_VOLUME = 1.5;
const SOFT_CLIP_KNEE = 0.9;
const SOFT_CLIP_CEILING = 0.995;
const SOFT_CLIP_HEADROOM = SOFT_CLIP_CEILING - SOFT_CLIP_KNEE;
const GAIN_RAMP_TC = 0.015;
const BRANCH_CROSSFADE_SEC = 0.015;
const TTS_FADE_OUT_SEC = 0.004;
const TTS_FADE_IN_SEC = 0.008;
const PLAYBACK_INIT_TIMEOUT_MS = 5000;
const PLAYBACK_FALLBACK_RESERVE_MS = 1500;
const ASR_RESUME_TIMEOUT_MS = 5000;
const DEVICE_ENUM_TIMEOUT_MS = 3000;
const DEFAULT_OUTPUT_MODE = "webaudio";
const DEFAULT_LATENCY_HINT = "balanced";
const VALID_OUTPUT_MODES = new Set(["webaudio", "media"]);

function clampVolume(value, fallback = 0.9) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(MAX_VOLUME, Math.max(0, num));
}

function normalizeOutputMode(mode) {
  return VALID_OUTPUT_MODES.has(mode) ? mode : DEFAULT_OUTPUT_MODE;
}

function normalizeSinkId(sinkId) {
  return typeof sinkId === "string" ? sinkId : "";
}

function errorMessage(err) {
  return String(err && err.message ? err.message : err);
}

function createCancelledError(message = "Operation cancelled") {
  const err = new Error(message);
  err.name = "AbortError";
  err.__ltCancelled = true;
  return err;
}

function createTimeoutError(message = "Operation timed out") {
  const err = new Error(message);
  err.name = "TimeoutError";
  err.__ltTimedOut = true;
  return err;
}

function isCancelledError(err) {
  return Boolean(err && err.__ltCancelled === true);
}

// Odd sample count guarantees exact midpoint 0 -> 0; |x| <= 0.90 is strictly linear,
// values above 0.90 are smoothly soft-clipped toward +/-0.995.
function createSoftClipCurve(samples = 65537) {
  const curve = new Float32Array(samples);
  const last = samples - 1;
  for (let i = 0; i < samples; i++) {
    const u = (i / last) * 2 - 1;
    const x = u * MAX_VOLUME;
    const ax = Math.abs(x);
    if (ax <= SOFT_CLIP_KNEE) {
      curve[i] = x;
    } else {
      curve[i] =
        Math.sign(x) *
        (SOFT_CLIP_KNEE +
          SOFT_CLIP_HEADROOM * Math.tanh((ax - SOFT_CLIP_KNEE) / SOFT_CLIP_HEADROOM));
    }
  }
  return curve;
}

// ── Shared capture & playback state ──
let captureGeneration = 0;
let outputGeneration = 0;
let outputQueue = Promise.resolve();
const activeCancelFns = new Set();
const sinkTargetStates = new WeakMap();

let ctxCap = null;
let ctxPlay = null;
let stream = null;
let ws = null;
let sourceCapNode = null;
let sourcePlayNode = null;
let workletNode = null;
let muteGain = null;

// Playback graph:
// sourcePlayNode -> playGain
//   -> directGain (1 when <= 1.0, 0 when > 1.0) ----------------------------+
//   -> softClipPreGain(1/1.5) -> softClipper(65537, 2x) -> limiterWetGain ---+-> outputBusGain -> sink
let playGain = null;
let directGain = null;
let softClipPreGain = null;
let softClipper = null;
let limiterWetGain = null;
let outputBusGain = null;
let playMediaDest = null;

let deviceChangeHandler = null;
let currentPort = 8799;
let hello = {};
let reconnectTimer = null;
let captureId = null;
let captureStatus = "idle";
let captureError = null;
let captureErrorKind = null; // null | "ctx" | "worklet" | "start"
let captureResumePending = false;

let playThroughEnabled = false;
let requestedOutputMode = DEFAULT_OUTPUT_MODE;
let activeOutputMode = DEFAULT_OUTPUT_MODE;
let activeOutputSinkKind = "none"; // "none" | "webaudio" | "media"
let requestedSinkId = "";
let effectiveSinkId = "";
let sinkSupported = false;
let sinkFallback = false;
let sinkOwnershipUncertain = false;
const previouslySeenSinks = new Set();
let playbackReady = false;
let playbackError = null;
let playChannelCount = 2;
let playMaxChannelCount = 2;
let userVolume = 0.9;
let isBoostBranchActive = false;
let branchFadeCompleteAt = 0;
let gainDropCompleteAt = 0;
let ttsMuted = false;

let mediaPlayAttemptSeq = 0;
let activeMediaPlayAttemptId = 0;
let activeMediaElBound = false;
let mediaPlayPending = false;

const playAudioEl = document.getElementById("playAudio");

// ── Generation-bound reporting ──
// Note (H-D): Never echo mutable user preferences (volume/outputMode/sinkId/playThrough)
// in routine internalStatus reports; background.js is the sole preference authority.
function reportFor(capGen, capId, state) {
  if (capGen !== captureGeneration || capId === null || capId !== captureId) return;
  try {
    const res = chrome.runtime.sendMessage({ action: "internalStatus", captureId: capId, state });
    if (res && typeof res.catch === "function") res.catch(() => {});
  } catch (e) {
    // ignore
  }
}

function sendTtsMuteFor(capGen, capId, muted) {
  if (capGen !== captureGeneration || capId === null || capId !== captureId) return;
  try {
    const res = chrome.runtime.sendMessage({ action: "ttsMute", captureId: capId, muted });
    if (res && typeof res.catch === "function") res.catch(() => {});
  } catch (e) {
    // ignore
  }
}

function buildPlaybackInfo() {
  if (!playThroughEnabled || !ctxPlay) return null;
  const info = {
    sampleRate: ctxPlay.sampleRate,
    outputMode: activeOutputMode,
    requestedOutputMode,
    requestedSinkId,
    effectiveSinkId,
    sinkSupported,
    sinkFallback,
    boostActive: userVolume > 1.0,
    latencyHint: DEFAULT_LATENCY_HINT,
  };
  if (activeOutputMode === "media") {
    // L-D: Read actual media destination track channelCount when verifiable; omit otherwise.
    const track =
      playMediaDest &&
      playMediaDest.stream &&
      typeof playMediaDest.stream.getAudioTracks === "function"
        ? playMediaDest.stream.getAudioTracks()[0]
        : null;
    const trackCh = Number(
      track && typeof track.getSettings === "function" ? track.getSettings().channelCount : NaN
    );
    if (Number.isFinite(trackCh) && trackCh > 0) {
      info.channelCount = trackCh;
    }
  } else {
    info.channelCount = playChannelCount;
    info.maxChannelCount = playMaxChannelCount;
  }
  return info;
}

function buildPingState() {
  return {
    status: captureStatus,
    wsConnected: Boolean(ws && ws.readyState === WebSocket.OPEN),
    ttsMuted,
    error: captureError,
    playbackReady: playbackReady && isOutputUnmutedAndReady(),
    playbackError,
    playbackInfo: buildPlaybackInfo(),
  };
}

// L-A: Require matching non-empty captureId on all capture-scoped control messages.
function isCaptureScopedMatch(msg) {
  if (msg.captureId === undefined || msg.captureId === null || msg.captureId === "") {
    return false;
  }
  return captureId !== null && msg.captureId === captureId;
}

function isCaptureHealthAlive() {
  if (captureStatus === "starting") return true;
  if (captureStatus !== "streaming" && captureStatus !== "reconnecting") return false;
  if (captureError) return false;
  if (!stream || typeof stream.getAudioTracks !== "function") return false;
  const tracks = stream.getAudioTracks();
  if (!tracks.some((t) => t && t.readyState === "live")) return false;
  if (!ctxCap) return false;
  // M-D: Allow initial bounded ctxCap.resume() pending window (cleared on timeout/error/resolve).
  if (ctxCap.state !== "running" && !captureResumePending) return false;
  return true;
}

// ── Runtime message router (Shared Protocol Contract) ──
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.action === "startStream") {
    start(msg.streamId, msg)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: errorMessage(err) }));
    return true;
  }

  if (msg.action === "pingOffscreen") {
    const idMatches = isCaptureScopedMatch(msg);
    const alive = idMatches && isCaptureHealthAlive();
    sendResponse({ ok: true, alive, state: buildPingState() });
    return true;
  }

  if (
    msg.action === "stopStream" ||
    msg.action === "setVolume" ||
    msg.action === "setOutputMode" ||
    msg.action === "setSinkId" ||
    msg.action === "setPlayThrough"
  ) {
    if (!isCaptureScopedMatch(msg)) {
      sendResponse({ ok: false, retryable: false, error: "Invalid or mismatched captureId" });
      return true;
    }
  }

  if (msg.action === "stopStream") {
    teardown()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.action === "setVolume") {
    userVolume = clampVolume(msg.volume, userVolume);
    if (!ttsMuted) {
      applyGain(false);
    }
    reportFor(captureGeneration, captureId, {
      playbackInfo: buildPlaybackInfo(),
    });
    sendResponse({ ok: true });
    return true;
  }

  if (msg.action === "setOutputMode") {
    const myCapGen = captureGeneration;
    const myCapId = captureId;
    requestedOutputMode = normalizeOutputMode(msg.outputMode);
    if (playThroughEnabled && stream) {
      // H-C2: Clear readiness immediately when switching output modes.
      muteOutputForSafety();
      playbackReady = false;
      enqueueOutputTask(myCapGen, myCapId, (isValid, registerCancel) =>
        ensureAndConnectPlayback(myCapGen, myCapId, isValid, registerCancel)
      ).then((res) => sendResponse(res));
      return true;
    }
    reportFor(myCapGen, myCapId, {
      playbackInfo: buildPlaybackInfo(),
    });
    sendResponse({ ok: true });
    return true;
  }

  if (msg.action === "setSinkId") {
    const myCapGen = captureGeneration;
    const myCapId = captureId;
    requestedSinkId = normalizeSinkId(msg.sinkId);
    if (playThroughEnabled && stream) {
      // H-B: Mute immediately before awaiting any queued/in-flight sink change.
      muteOutputForSafety();
      playbackReady = false;
      enqueueOutputTask(myCapGen, myCapId, (isValid, registerCancel) =>
        applyRequestedSinkTask(myCapGen, myCapId, isValid, registerCancel)
      ).then((res) => sendResponse(res));
      return true;
    }
    reportFor(myCapGen, myCapId, {
      playbackInfo: buildPlaybackInfo(),
    });
    sendResponse({ ok: true });
    return true;
  }

  if (msg.action === "setPlayThrough") {
    const myCapGen = captureGeneration;
    const myCapId = captureId;
    const enabled = msg.playThrough === true;
    playThroughEnabled = enabled;
    if (!stream) {
      if (!enabled) {
        playbackReady = false;
        playbackError = null;
      }
      reportFor(myCapGen, myCapId, {
        playbackReady,
        playbackError,
        playbackInfo: buildPlaybackInfo(),
      });
      sendResponse({ ok: true });
      return true;
    }
    enqueueOutputTask(myCapGen, myCapId, (isValid, registerCancel) => {
      if (enabled) {
        return ensureAndConnectPlayback(myCapGen, myCapId, isValid, registerCancel);
      }
      if (!isValid()) return makeTaskCancelled();
      teardownPlaybackGraph(true);
      reportFor(myCapGen, myCapId, {
        playbackReady: false,
        playbackError: null,
        playbackInfo: null,
      });
      return { ok: true };
    }).then((res) => sendResponse(res));
    return true;
  }

  return false;
});

// ── Deadline, timeout & cancellation helpers ──
function cancelActiveOutputWaits() {
  for (const fn of Array.from(activeCancelFns)) {
    try {
      fn();
    } catch (e) {
      // ignore
    }
  }
  activeCancelFns.clear();
}

function runWithDeadline(promise, deadlineMs, label, registerCancel) {
  return new Promise((resolve, reject) => {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      reject(createTimeoutError(`${label} timed out`));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(createTimeoutError(`${label} timed out after ${remaining}ms`));
    }, remaining);

    const cancel = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createCancelledError(`${label} cancelled`));
    };
    if (typeof registerCancel === "function") {
      registerCancel(cancel);
    }

    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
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

function runWithGuard(promise, timeoutMs, label, registerCancel) {
  return runWithDeadline(promise, Date.now() + timeoutMs, label, registerCancel);
}

function makeTaskCancelled(error = "Operation cancelled") {
  return { ok: false, cancelled: true, retryable: false, error };
}

function makeTaskFailure(error, retryable = true) {
  return {
    ok: false,
    retryable: Boolean(retryable),
    error: error || "Playback task failed",
  };
}

function enqueueOutputTask(capGen, capId, taskFn) {
  const myOutGen = ++outputGeneration;
  cancelActiveOutputWaits();

  const isValid = () =>
    capGen === captureGeneration &&
    myOutGen === outputGeneration &&
    capId !== null &&
    capId === captureId;

  const taskCancelFns = new Set();
  const registerCancel = (fn) => {
    if (!isValid()) {
      fn();
      return;
    }
    taskCancelFns.add(fn);
    activeCancelFns.add(fn);
  };

  const next = outputQueue.then(async () => {
    if (!isValid()) return makeTaskCancelled();
    try {
      const result = await taskFn(isValid, registerCancel);
      if (!isValid()) return makeTaskCancelled();
      if (result && typeof result === "object" && typeof result.ok === "boolean") {
        return result;
      }
      return { ok: true };
    } catch (err) {
      if (!isValid() || isCancelledError(err)) {
        return makeTaskCancelled(errorMessage(err));
      }
      console.warn("Playback task error:", err);
      muteOutputForSafety();
      playbackReady = false;
      playbackError = errorMessage(err);
      reportFor(capGen, capId, {
        playbackReady,
        playbackError,
        playbackInfo: buildPlaybackInfo(),
      });
      const retryable =
        err && typeof err.__ltRetryable === "boolean" ? err.__ltRetryable : true;
      return makeTaskFailure(playbackError, retryable);
    } finally {
      for (const fn of taskCancelFns) {
        activeCancelFns.delete(fn);
      }
      taskCancelFns.clear();
    }
  });

  outputQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

// ── AudioParam smoothing helpers (M1, M4, M-F) ──
function cancelParamHold(param, now) {
  if (!param) return false;
  if (typeof param.cancelAndHoldAtTime === "function") {
    param.cancelAndHoldAtTime(now);
    return true;
  }
  if (typeof param.cancelScheduledValues === "function") {
    param.cancelScheduledValues(now);
  }
  return false;
}

function rampParamTarget(param, target, now, tcSec) {
  if (!param) return;
  cancelParamHold(param, now);
  if (typeof param.setTargetAtTime === "function") {
    param.setTargetAtTime(target, now, tcSec);
  } else {
    param.value = target;
  }
}

function rampParamLinear(param, target, now, durationSec) {
  if (!param) return;
  const held = cancelParamHold(param, now);
  if (!held && typeof param.setValueAtTime === "function") {
    param.setValueAtTime(param.value, now);
  }
  if (typeof param.linearRampToValueAtTime === "function") {
    param.linearRampToValueAtTime(target, now + durationSec);
  } else {
    param.value = target;
  }
}

function setParamImmediate(param, target, ctx) {
  if (!param) return;
  const now = ctx ? ctx.currentTime : 0;
  cancelParamHold(param, now);
  param.value = target;
}

function muteOutputForSafety() {
  if (outputBusGain) {
    setParamImmediate(outputBusGain.gain, 0, ctxPlay);
  }
  if (playAudioEl) {
    try {
      playAudioEl.muted = true;
    } catch (e) {
      // ignore
    }
  }
}

function unmuteOutputBus() {
  if (outputBusGain) {
    setParamImmediate(outputBusGain.gain, 1.0, ctxPlay);
  }
}

function applyBranchMixImmediate() {
  if (!directGain || !limiterWetGain) return;
  const boost = userVolume > 1.0;
  setParamImmediate(directGain.gain, boost ? 0 : 1, ctxPlay);
  setParamImmediate(limiterWetGain.gain, boost ? 1 : 0, ctxPlay);
  isBoostBranchActive = boost;
  branchFadeCompleteAt = 0;
  gainDropCompleteAt = 0;
}

// M-F: Prevent overshoot when crossing 100%:
// - Raising past 1.0: switch to limiter branch FIRST while gain <= 1.0, THEN boost gain.
// - Subsequent boosts while limiter fade-out is still running stay held <= 1.0 until branchFadeCompleteAt.
// - Dropping <= 1.0: lower gain to <= 1.0 FIRST while limiter active, THEN switch to direct branch.
function applyGain(immediate = false) {
  if (!playGain) return;
  const wantBoost = userVolume > 1.0;
  const target = ttsMuted ? 0 : userVolume;

  if (!ctxPlay || immediate) {
    setParamImmediate(playGain.gain, target, ctxPlay);
    applyBranchMixImmediate();
    return;
  }

  const now = ctxPlay.currentTime;
  if (ttsMuted || !directGain || !limiterWetGain) {
    rampParamTarget(playGain.gain, target, now, GAIN_RAMP_TC);
    return;
  }

  if (!isBoostBranchActive && wantBoost) {
    const fadeEnd = Math.max(branchFadeCompleteAt, now + BRANCH_CROSSFADE_SEC);
    const heldPlay = cancelParamHold(playGain.gain, now);
    const currentGain = Number.isFinite(playGain.gain.value) ? playGain.gain.value : 0;
    const safePreGain = Math.min(1.0, Math.max(0, currentGain));
    if (typeof playGain.gain.setValueAtTime === "function") {
      if (!heldPlay || currentGain > 1.0) {
        playGain.gain.setValueAtTime(safePreGain, now);
      }
      playGain.gain.setValueAtTime(safePreGain, fadeEnd);
    } else if (currentGain > 1.0) {
      playGain.gain.value = 1.0;
    }

    if (
      typeof directGain.gain.setValueAtTime === "function" &&
      typeof directGain.gain.linearRampToValueAtTime === "function" &&
      typeof limiterWetGain.gain.setValueAtTime === "function" &&
      typeof limiterWetGain.gain.linearRampToValueAtTime === "function"
    ) {
      cancelParamHold(directGain.gain, now);
      cancelParamHold(limiterWetGain.gain, now);
      directGain.gain.setValueAtTime(
        Number.isFinite(directGain.gain.value) ? directGain.gain.value : 1,
        now
      );
      limiterWetGain.gain.setValueAtTime(
        Number.isFinite(limiterWetGain.gain.value) ? limiterWetGain.gain.value : 0,
        now
      );
      directGain.gain.linearRampToValueAtTime(0, fadeEnd);
      limiterWetGain.gain.linearRampToValueAtTime(1, fadeEnd);
    } else {
      setParamImmediate(directGain.gain, 0, ctxPlay);
      setParamImmediate(limiterWetGain.gain, 1, ctxPlay);
    }

    if (typeof playGain.gain.setTargetAtTime === "function") {
      playGain.gain.setTargetAtTime(userVolume, fadeEnd, GAIN_RAMP_TC);
    } else {
      playGain.gain.value = userVolume;
    }
    isBoostBranchActive = true;
    branchFadeCompleteAt = fadeEnd;
    gainDropCompleteAt = 0;
    return;
  }

  if (isBoostBranchActive && wantBoost && now < branchFadeCompleteAt) {
    // Hold playGain <= 1.0 until the in-progress fade to the limiter branch completes.
    const heldPlay = cancelParamHold(playGain.gain, now);
    const currentGain = Number.isFinite(playGain.gain.value) ? playGain.gain.value : 0;
    const safePreGain = Math.min(1.0, Math.max(0, currentGain));
    if (typeof playGain.gain.setValueAtTime === "function") {
      if (!heldPlay || currentGain > 1.0) {
        playGain.gain.setValueAtTime(safePreGain, now);
      }
      playGain.gain.setValueAtTime(safePreGain, branchFadeCompleteAt);
    } else if (currentGain > 1.0) {
      playGain.gain.value = 1.0;
    }
    if (typeof playGain.gain.setTargetAtTime === "function") {
      playGain.gain.setTargetAtTime(userVolume, branchFadeCompleteAt, GAIN_RAMP_TC);
    } else {
      playGain.gain.value = userVolume;
    }
    return;
  }

  if (isBoostBranchActive && !wantBoost) {
    const dropEnd = now + BRANCH_CROSSFADE_SEC;
    rampParamLinear(playGain.gain, userVolume, now, BRANCH_CROSSFADE_SEC);

    if (
      typeof directGain.gain.setValueAtTime === "function" &&
      typeof directGain.gain.linearRampToValueAtTime === "function" &&
      typeof limiterWetGain.gain.setValueAtTime === "function" &&
      typeof limiterWetGain.gain.linearRampToValueAtTime === "function"
    ) {
      cancelParamHold(directGain.gain, now);
      cancelParamHold(limiterWetGain.gain, now);
      const curD = Number.isFinite(directGain.gain.value) ? directGain.gain.value : 0;
      const curW = Number.isFinite(limiterWetGain.gain.value) ? limiterWetGain.gain.value : 1;
      directGain.gain.setValueAtTime(curD, now);
      limiterWetGain.gain.setValueAtTime(curW, now);
      directGain.gain.setValueAtTime(curD, dropEnd);
      limiterWetGain.gain.setValueAtTime(curW, dropEnd);
      directGain.gain.linearRampToValueAtTime(1, dropEnd + BRANCH_CROSSFADE_SEC);
      limiterWetGain.gain.linearRampToValueAtTime(0, dropEnd + BRANCH_CROSSFADE_SEC);
    } else {
      setParamImmediate(directGain.gain, 1, ctxPlay);
      setParamImmediate(limiterWetGain.gain, 0, ctxPlay);
    }
    isBoostBranchActive = false;
    branchFadeCompleteAt = 0;
    gainDropCompleteAt = dropEnd;
    return;
  }

  // M-F: Do not cancel an in-progress drop from > 1.0 or open directGain before gainDropCompleteAt.
  if (!isBoostBranchActive && !wantBoost && now < gainDropCompleteAt) {
    const remainingDrop = Math.max(0, gainDropCompleteAt - now);
    rampParamLinear(playGain.gain, userVolume, now, remainingDrop);
    return;
  }

  rampParamTarget(playGain.gain, target, now, GAIN_RAMP_TC);
}

function setTtsMuted(muted, capGen = captureGeneration, capId = captureId) {
  if (capGen !== captureGeneration || capId === null || capId !== captureId) return;
  const nextMuted = Boolean(muted);
  if (nextMuted === ttsMuted) return;
  ttsMuted = nextMuted;
  if (playGain) {
    if (!ctxPlay) {
      setParamImmediate(playGain.gain, nextMuted ? 0 : userVolume, null);
      applyBranchMixImmediate();
    } else {
      const now = ctxPlay.currentTime;
      if (nextMuted) {
        rampParamLinear(playGain.gain, 0, now, TTS_FADE_OUT_SEC);
      } else {
        // Sync bypass/limiter branches while gain is still 0 to prevent clicks.
        applyBranchMixImmediate();
        rampParamLinear(playGain.gain, userVolume, now, TTS_FADE_IN_SEC);
      }
    }
  }
  sendTtsMuteFor(capGen, capId, ttsMuted);
  reportFor(capGen, capId, { ttsMuted });
}

// ── Channel & Sink management (H-B, H-C, M-A, M3) ──
function readContextSinkId(ctx) {
  if (!ctx || !("sinkId" in ctx)) return null;
  if (typeof ctx.sinkId === "string") return ctx.sinkId;
  if (ctx.sinkId && typeof ctx.sinkId === "object" && ctx.sinkId.type === "none") {
    return "none";
  }
  return null;
}

function updatePlayChannelConfig() {
  if (!ctxPlay || !ctxPlay.destination) return;
  const audioTrack = stream && stream.getAudioTracks ? stream.getAudioTracks()[0] : null;
  const trackChannels = Number(audioTrack?.getSettings?.()?.channelCount) || 2;
  const maxCh = Number(ctxPlay.destination.maxChannelCount) || 2;
  const desiredCh = Math.min(maxCh, Math.max(2, trackChannels));
  try {
    ctxPlay.destination.channelInterpretation = "speakers";
    ctxPlay.destination.channelCount = desiredCh;
  } catch (e) {
    // ignore unsupported channelCount mutation
  }
  const actualCh = Number(ctxPlay.destination.channelCount) || desiredCh;
  playMaxChannelCount = maxCh;
  playChannelCount = Math.min(maxCh, Math.max(1, actualCh));
  if (playMediaDest) {
    try {
      playMediaDest.channelCount = playChannelCount;
    } catch (e) {
      // ignore
    }
  }
  if (outputBusGain) {
    try {
      outputBusGain.channelInterpretation = "speakers";
    } catch (e) {
      // ignore
    }
  }
}

async function enumerateAudioOutputs(deadlineMs, registerCancel) {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== "function") {
    return { available: false, outputs: null };
  }
  const enumDeadline = Math.min(deadlineMs, Date.now() + DEVICE_ENUM_TIMEOUT_MS);
  if (enumDeadline <= Date.now()) {
    return { available: false, outputs: null };
  }
  try {
    const list = await runWithDeadline(
      navigator.mediaDevices.enumerateDevices(),
      enumDeadline,
      "enumerateDevices",
      registerCancel
    );
    if (!Array.isArray(list)) return { available: false, outputs: null };
    return {
      available: true,
      outputs: list.filter((d) => d && d.kind === "audiooutput"),
    };
  } catch (err) {
    if (isCancelledError(err)) throw err;
    return { available: false, outputs: null };
  }
}

// H-C1: Only treat empty/unpermissioned lists as "probe setSinkId" when the sink was never
// previously seen OR applied on targetObj. Once a sink has been seen or successfully applied,
// disappearing into [] / empty deviceIds must NOT trust a no-op setSinkId(sameId).
async function isSinkMissing(sinkId, deadlineMs, registerCancel, targetObj, isRecheck = false) {
  if (!sinkId) return false;
  const alreadyApplied = Boolean(
    previouslySeenSinks.has(sinkId) || (isRecheck && targetObj && targetObj.sinkId === sinkId)
  );
  const { available, outputs } = await enumerateAudioOutputs(deadlineMs, registerCancel);
  if (!available || !outputs) return false;
  if (outputs.length > 0) {
    for (const d of outputs) {
      if (d && d.deviceId) previouslySeenSinks.add(d.deviceId);
    }
    if (outputs.some((d) => d.deviceId === sinkId)) {
      return false;
    }
    if (outputs.every((d) => !d.deviceId)) {
      return alreadyApplied;
    }
    return true;
  }
  return alreadyApplied;
}

// H-B: Strictly serialize native setSinkId calls per physical output object and reconcile late ops.
function getSinkTargetState(targetObj) {
  let state = sinkTargetStates.get(targetObj);
  if (!state) {
    state = { chain: Promise.resolve(), pendingCount: 0, wedged: false, lastSettledSinkId: null };
    sinkTargetStates.set(targetObj, state);
  }
  return state;
}

function hasPendingSinkOp(targetObj) {
  return Boolean(targetObj && getSinkTargetState(targetObj).pendingCount > 0);
}

function scheduleLateSinkReconcile(targetObj, capGen, capId, settledSinkId, settledErr) {
  if (capGen !== captureGeneration || capId !== captureId || !playThroughEnabled) return;
  const isCurrentTarget =
    (activeOutputSinkKind === "media" && targetObj === playAudioEl) ||
    (activeOutputSinkKind === "webaudio" && targetObj === ctxPlay) ||
    (activeOutputSinkKind === "none" && (targetObj === ctxPlay || targetObj === playAudioEl));
  if (!isCurrentTarget) return;

  const needsReconcile =
    sinkOwnershipUncertain || (settledErr === null && settledSinkId !== requestedSinkId);
  if (!needsReconcile) return;

  // Mute immediately before enqueueing reconciliation so stale sink cannot emit audio.
  muteOutputForSafety();
  playbackReady = false;
  enqueueOutputTask(capGen, capId, (isValid, registerCancel) =>
    applyRequestedSinkTask(capGen, capId, isValid, registerCancel)
  );
}

async function runSerializedSinkOp(targetObj, sinkId, deadlineMs, isValid, registerCancel, capGen, capId) {
  const state = getSinkTargetState(targetObj);

  if (deadlineMs <= Date.now()) {
    sinkOwnershipUncertain = true;
    muteOutputForSafety();
    return {
      ok: false,
      cancelled: false,
      timedOut: true,
      error: `setSinkId(${sinkId || "default"}) timed out`,
    };
  }

  if (state.pendingCount > 0) {
    try {
      await runWithDeadline(state.chain, deadlineMs, "prior setSinkId", registerCancel);
    } catch (err) {
      if (!isValid() || isCancelledError(err)) {
        return { cancelled: true };
      }
      state.wedged = true;
      sinkOwnershipUncertain = true;
      muteOutputForSafety();
      return {
        ok: false,
        cancelled: false,
        timedOut: true,
        error: `先前的输出设备切换尚未完成: ${errorMessage(err)}`,
      };
    }
    if (!isValid()) return { cancelled: true };
  }

  // NEW-6: Re-check deadline BEFORE launching native setSinkId so expired budgets never wedge sinkTargetStates.
  if (deadlineMs <= Date.now()) {
    sinkOwnershipUncertain = true;
    muteOutputForSafety();
    return {
      ok: false,
      cancelled: false,
      timedOut: true,
      error: `setSinkId(${sinkId || "default"}) timed out`,
    };
  }

  state.pendingCount++;
  let nativePromise;
  try {
    nativePromise = Promise.resolve(targetObj.setSinkId(sinkId));
  } catch (syncErr) {
    nativePromise = Promise.reject(syncErr);
  }

  let finishedNormally = false;
  let waitedPastCompletion = false;

  const tracked = nativePromise.then(
    () => {
      state.pendingCount = Math.max(0, state.pendingCount - 1);
      state.lastSettledSinkId = sinkId;
      if (state.pendingCount === 0) state.wedged = false;
      finishedNormally = true;
      if (waitedPastCompletion) {
        scheduleLateSinkReconcile(targetObj, capGen, capId, sinkId, null);
      }
    },
    (err) => {
      state.pendingCount = Math.max(0, state.pendingCount - 1);
      if (state.pendingCount === 0) state.wedged = false;
      finishedNormally = true;
      if (waitedPastCompletion) {
        scheduleLateSinkReconcile(targetObj, capGen, capId, sinkId, err);
      }
    }
  );
  state.chain = tracked;

  try {
    await runWithDeadline(
      nativePromise,
      deadlineMs,
      `setSinkId(${sinkId || "default"})`,
      registerCancel
    );
    if (!isValid()) {
      waitedPastCompletion = !finishedNormally;
      return { cancelled: true };
    }
    return { ok: true, cancelled: false, timedOut: false };
  } catch (err) {
    if (!finishedNormally) {
      waitedPastCompletion = true;
      if (err && err.__ltTimedOut) {
        state.wedged = true;
        sinkOwnershipUncertain = true;
        muteOutputForSafety();
      }
    }
    if (!isValid() || isCancelledError(err)) {
      return { cancelled: true };
    }
    return {
      ok: false,
      cancelled: false,
      timedOut: Boolean(err && err.__ltTimedOut),
      error: errorMessage(err),
    };
  }
}

// M-A: Single shared deadline across enumeration + primary setSinkId + fallback setSinkId("").
// Never starts a second 5s wait after primary setSinkId times out.
async function applySinkToTarget(
  targetObj,
  sinkId,
  isValid,
  registerCancel,
  capGen,
  capId,
  deadlineMs,
  isRecheck = false
) {
  const supported = Boolean(targetObj && typeof targetObj.setSinkId === "function");
  const desired = normalizeSinkId(sinkId);
  sinkSupported = supported;

  if (!supported) {
    sinkFallback = false;
    effectiveSinkId = "";
    sinkOwnershipUncertain = false;
    if (desired) {
      return {
        ok: false,
        cancelled: false,
        retryable: false,
        fallback: false,
        sinkSupported: false,
        effectiveSinkId: "",
        error: "当前浏览器环境不支持切换音频输出设备 (setSinkId)",
      };
    }
    return {
      ok: true,
      cancelled: false,
      fallback: false,
      sinkSupported: false,
      effectiveSinkId: "",
      error: null,
    };
  }

  const tryFallbackDefault = async (reason) => {
    if (Date.now() >= deadlineMs) {
      sinkFallback = false;
      sinkOwnershipUncertain = true;
      muteOutputForSafety();
      return {
        ok: false,
        cancelled: false,
        fallback: false,
        sinkSupported: true,
        effectiveSinkId,
        error: `${reason}，已超出切换超时预算`,
      };
    }
    const fbRes = await runSerializedSinkOp(
      targetObj,
      "",
      deadlineMs,
      isValid,
      registerCancel,
      capGen,
      capId
    );
    if (fbRes.cancelled) return { cancelled: true };
    if (fbRes.ok) {
      effectiveSinkId = "";
      sinkFallback = true;
      sinkOwnershipUncertain = false;
      return {
        ok: true,
        cancelled: false,
        fallback: true,
        sinkSupported: true,
        effectiveSinkId: "",
        error: null,
      };
    }
    sinkFallback = false;
    sinkOwnershipUncertain = Boolean(fbRes.timedOut);
    muteOutputForSafety();
    return {
      ok: false,
      cancelled: false,
      fallback: false,
      sinkSupported: true,
      effectiveSinkId,
      error: `${reason}，且回退默认设备失败: ${fbRes.error}`,
    };
  };

  if (desired) {
    let missing = false;
    try {
      missing = await isSinkMissing(desired, deadlineMs, registerCancel, targetObj, isRecheck);
    } catch (err) {
      if (!isValid() || isCancelledError(err)) return { cancelled: true };
    }
    if (!isValid()) return { cancelled: true };
    if (missing) {
      return tryFallbackDefault("指定输出设备已断开");
    }

    const res = await runSerializedSinkOp(
      targetObj,
      desired,
      deadlineMs,
      isValid,
      registerCancel,
      capGen,
      capId
    );
    if (res.cancelled) return { cancelled: true };
    if (res.ok) {
      const reported =
        targetObj === ctxPlay
          ? readContextSinkId(targetObj)
          : typeof targetObj.sinkId === "string"
            ? targetObj.sinkId
            : null;
      effectiveSinkId = reported !== null ? reported : desired;
      if (effectiveSinkId === desired) {
        previouslySeenSinks.add(desired);
      }
      sinkFallback = desired !== "" && effectiveSinkId === "";
      sinkOwnershipUncertain = false;
      return {
        ok: true,
        cancelled: false,
        fallback: sinkFallback,
        sinkSupported: true,
        effectiveSinkId,
        error: null,
      };
    }
    if (res.timedOut) {
      sinkFallback = false;
      sinkOwnershipUncertain = true;
      muteOutputForSafety();
      return {
        ok: false,
        cancelled: false,
        fallback: false,
        sinkSupported: true,
        effectiveSinkId,
        error: `切换输出设备超时: ${res.error}`,
      };
    }
    return tryFallbackDefault(`切换输出设备失败: ${res.error}`);
  }

  const res = await runSerializedSinkOp(
    targetObj,
    "",
    deadlineMs,
    isValid,
    registerCancel,
    capGen,
    capId
  );
  if (res.cancelled) return { cancelled: true };
  if (res.ok) {
    effectiveSinkId = "";
    sinkFallback = false;
    sinkOwnershipUncertain = false;
    return {
      ok: true,
      cancelled: false,
      fallback: false,
      sinkSupported: true,
      effectiveSinkId: "",
      error: null,
    };
  }
  sinkFallback = false;
  sinkOwnershipUncertain = Boolean(res.timedOut);
  muteOutputForSafety();
  return {
    ok: false,
    cancelled: false,
    fallback: false,
    sinkSupported: true,
    effectiveSinkId,
    error: `切换默认输出设备失败: ${res.error}`,
  };
}

// H-C: Ensure processing AudioContext is running in BOTH webaudio and media modes.
async function ensureContextRunning(ctx, deadlineMs, isValid, registerCancel) {
  if (!ctx) return { ok: false, cancelled: false, error: "AudioContext missing" };
  if (ctx.state === "running") return { ok: true, cancelled: false, error: null };
  if (typeof ctx.resume === "function") {
    try {
      await runWithDeadline(ctx.resume(), deadlineMs, "ctxPlay.resume", registerCancel);
    } catch (err) {
      if (!isValid() || isCancelledError(err)) return { cancelled: true };
      return { ok: false, cancelled: false, error: `恢复回放上下文失败: ${errorMessage(err)}` };
    }
    if (!isValid()) return { cancelled: true };
  }
  if (ctx.state !== "running") {
    return { ok: false, cancelled: false, error: `回放上下文未运行 (${ctx.state})` };
  }
  return { ok: true, cancelled: false, error: null };
}

// ── Output stage lifecycle (single connected sink invariant, L3 reuse) ──
function stopMediaDestTracks(dest) {
  if (!dest) return;
  try {
    if (dest.stream && typeof dest.stream.getTracks === "function") {
      for (const track of dest.stream.getTracks()) {
        try {
          track.stop();
        } catch (e) {
          // ignore
        }
      }
    }
  } catch (e) {
    // ignore
  }
}

function disconnectOutputStage() {
  activeMediaElBound = false;
  mediaPlayPending = false;
  activeMediaPlayAttemptId = ++mediaPlayAttemptSeq;

  if (outputBusGain) {
    try {
      outputBusGain.disconnect();
    } catch (e) {
      // ignore
    }
  }
  if (playAudioEl) {
    try {
      playAudioEl.muted = true;
    } catch (e) {
      // ignore
    }
    try {
      playAudioEl.pause();
    } catch (e) {
      // ignore
    }
    try {
      playAudioEl.srcObject = null;
    } catch (e) {
      // ignore
    }
  }
  activeOutputSinkKind = "none";
}

function ensurePlayMediaDest() {
  if (!ctxPlay) return null;
  if (!playMediaDest) {
    playMediaDest = ctxPlay.createMediaStreamDestination();
  }
  try {
    playMediaDest.channelCount = playChannelCount;
  } catch (e) {
    // ignore unsupported channelCount mutation
  }
  return playMediaDest;
}

function isOutputUnmutedAndReady() {
  if (activeOutputSinkKind === "none" || sinkOwnershipUncertain) return false;
  if (!ctxPlay || ctxPlay.state !== "running") return false;
  if (outputBusGain && outputBusGain.gain.value <= 0) return false;
  if (activeOutputSinkKind === "media") {
    if (mediaPlayPending) return false;
    if (!playAudioEl || playAudioEl.muted === true) return false;
    if (hasPendingSinkOp(playAudioEl)) return false;
    return true;
  }
  if (activeOutputSinkKind === "webaudio") {
    if (hasPendingSinkOp(ctxPlay)) return false;
    return true;
  }
  return false;
}

function attachPlaybackContextListeners(ctx, capGen, capId) {
  if (!ctx) return;

  ctx.onerror = (ev) => {
    if (ctx !== ctxPlay || capGen !== captureGeneration || capId !== captureId) return;
    const detail = ev && ev.message ? ev.message : "AudioContext render error";
    muteOutputForSafety();
    playbackReady = false;
    playbackError = detail;
    reportFor(capGen, capId, {
      playbackReady,
      playbackError,
      playbackInfo: buildPlaybackInfo(),
    });
    if (
      playThroughEnabled &&
      stream &&
      (activeOutputSinkKind === "webaudio" || activeOutputSinkKind === "media")
    ) {
      enqueueOutputTask(capGen, capId, (isValid, registerCancel) =>
        recoverPlaybackContext(capGen, capId, isValid, registerCancel)
      );
    }
  };

  ctx.onstatechange = () => {
    if (ctx !== ctxPlay || capGen !== captureGeneration || capId !== captureId) return;
    if (ctx.state === "running") {
      updatePlayChannelConfig();
      // H-C2: Never mark playbackReady=true while play() is pending, sink op pending, or output muted.
      if (!playbackError && isOutputUnmutedAndReady()) {
        playbackReady = true;
      }
      reportFor(capGen, capId, {
        playbackReady,
        playbackError,
        playbackInfo: buildPlaybackInfo(),
      });
    } else if (ctx.state === "suspended" && playThroughEnabled && activeOutputSinkKind !== "none") {
      playbackReady = false;
      reportFor(capGen, capId, {
        playbackReady,
        playbackError,
        playbackInfo: buildPlaybackInfo(),
      });
    }
  };

  ctx.onsinkchange = () => {
    if (ctx !== ctxPlay || capGen !== captureGeneration || capId !== captureId) return;
    // M4: In media mode, playAudioEl owns physical sink routing; ignore ctxPlay.onsinkchange.
    if (activeOutputSinkKind === "media" || activeOutputMode === "media") return;
    const actualSink = readContextSinkId(ctx);
    if (actualSink !== null) {
      effectiveSinkId = actualSink;
      sinkFallback = requestedSinkId !== "" && effectiveSinkId === "";
    }
    updatePlayChannelConfig();
    reportFor(capGen, capId, {
      playbackReady,
      playbackError,
      playbackInfo: buildPlaybackInfo(),
    });
  };
}

function clearPlaybackContextListeners(ctx) {
  if (!ctx) return;
  try {
    ctx.onerror = null;
    ctx.onstatechange = null;
    ctx.onsinkchange = null;
  } catch (e) {
    // ignore
  }
}

function ensureDeviceChangeListener(capGen, capId) {
  if (deviceChangeHandler || !navigator.mediaDevices || !navigator.mediaDevices.addEventListener) {
    return;
  }
  deviceChangeHandler = () => {
    if (capGen !== captureGeneration || capId !== captureId || !playThroughEnabled || !stream) {
      return;
    }
    enqueueOutputTask(capGen, capId, (isValid, registerCancel) =>
      handleDeviceChange(capGen, capId, isValid, registerCancel)
    );
  };
  navigator.mediaDevices.addEventListener("devicechange", deviceChangeHandler);
}

function removeDeviceChangeListener() {
  if (deviceChangeHandler && navigator.mediaDevices && navigator.mediaDevices.removeEventListener) {
    try {
      navigator.mediaDevices.removeEventListener("devicechange", deviceChangeHandler);
    } catch (e) {
      // ignore
    }
  }
  deviceChangeHandler = null;
}

function teardownPlaybackGraph(keepLogicalPlayThrough = false) {
  if (!keepLogicalPlayThrough || !playThroughEnabled) {
    removeDeviceChangeListener();
  }

  // Keep physical output strictly muted before disconnecting (M4).
  if (playGain) {
    setParamImmediate(playGain.gain, 0, ctxPlay);
  }
  muteOutputForSafety();
  disconnectOutputStage();

  if (playMediaDest) {
    stopMediaDestTracks(playMediaDest);
    try {
      playMediaDest.disconnect();
    } catch (e) {
      // ignore
    }
    playMediaDest = null;
  }

  for (const node of [
    outputBusGain,
    limiterWetGain,
    softClipper,
    softClipPreGain,
    directGain,
    playGain,
    sourcePlayNode,
  ]) {
    if (node) {
      try {
        node.disconnect();
      } catch (e) {
        // ignore
      }
    }
  }
  outputBusGain = null;
  limiterWetGain = null;
  softClipper = null;
  softClipPreGain = null;
  directGain = null;
  playGain = null;
  sourcePlayNode = null;

  if (ctxPlay) {
    const oldCtx = ctxPlay;
    ctxPlay = null;
    clearPlaybackContextListeners(oldCtx);
    try {
      const p = oldCtx.close();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (e) {
      // ignore
    }
  }

  activeOutputSinkKind = "none";
  activeOutputMode = requestedOutputMode;
  effectiveSinkId = "";
  sinkSupported = false;
  sinkFallback = false;
  sinkOwnershipUncertain = false;
  playbackReady = false;
  playbackError = null;
  playChannelCount = 2;
  playMaxChannelCount = 2;
  isBoostBranchActive = false;
  branchFadeCompleteAt = 0;
  gainDropCompleteAt = 0;
  if (!keepLogicalPlayThrough) {
    playThroughEnabled = false;
  }
}

async function ensurePlaybackGraph(
  capGen,
  capId,
  isValid,
  registerCancel,
  deadlineMs,
  mode = DEFAULT_OUTPUT_MODE
) {
  const wantMedia = mode === "media";
  if (ctxPlay && outputBusGain && playGain) {
    if (wantMedia) {
      const currentCtxSink = readContextSinkId(ctxPlay);
      if (currentCtxSink && currentCtxSink !== "none") {
        // M4: Decouple processing context from a previously bound physical sink in media mode.
        teardownPlaybackGraph(true);
      } else {
        updatePlayChannelConfig();
        return { ready: true, sinkFallbackFromInit: false };
      }
    } else {
      updatePlayChannelConfig();
      return { ready: true, sinkFallbackFromInit: false };
    }
  }

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    const err = new Error("AudioContext unavailable");
    err.__ltRetryable = false;
    throw err;
  }

  const baseOpts = { latencyHint: DEFAULT_LATENCY_HINT };
  let localCtx = null;
  let triedRequestedSink = false;
  let sinkFallbackFromInit = false;

  // M4 + NEW-2: Only pass requestedSinkId to AudioContext ctor in webaudio mode, and
  // pre-check whether the saved sink is already absent so startup falls back cleanly.
  if (!wantMedia && requestedSinkId) {
    let missing = false;
    try {
      missing = await isSinkMissing(requestedSinkId, deadlineMs, registerCancel, null, false);
    } catch (err) {
      if (!isValid() || isCancelledError(err)) return { ready: false, cancelled: true };
    }
    if (!isValid()) return { ready: false, cancelled: true };

    if (!missing) {
      triedRequestedSink = true;
      try {
        localCtx = new AudioCtx({ ...baseOpts, sinkId: requestedSinkId });
      } catch (e) {
        localCtx = null;
        sinkFallbackFromInit = true;
      }
    }
  }

  if (!localCtx) {
    localCtx = new AudioCtx(baseOpts);
  }

  if (!isValid()) {
    try {
      localCtx.close();
    } catch (e) {
      // ignore
    }
    return { ready: false, cancelled: true };
  }

  const primaryResumeDeadlineMs =
    triedRequestedSink && !sinkFallbackFromInit
      ? Math.min(deadlineMs, Math.max(Date.now() + 250, deadlineMs - PLAYBACK_FALLBACK_RESERVE_MS))
      : deadlineMs;
  let resumeRes = await ensureContextRunning(localCtx, primaryResumeDeadlineMs, isValid, registerCancel);
  if (resumeRes.cancelled) {
    try {
      localCtx.close();
    } catch (e) {
      // ignore
    }
    return { ready: false, cancelled: true };
  }
  if (!resumeRes.ok && triedRequestedSink && !sinkFallbackFromInit) {
    // NEW-2: Requested sink failed/hung during initial AudioContext resume; fall back to default sink.
    try {
      localCtx.close();
    } catch (e) {
      // ignore
    }
    localCtx = new AudioCtx(baseOpts);
    sinkFallbackFromInit = true;
    const fallbackDeadlineMs = Math.max(deadlineMs, Date.now() + PLAYBACK_FALLBACK_RESERVE_MS);
    resumeRes = await ensureContextRunning(localCtx, fallbackDeadlineMs, isValid, registerCancel);
    if (resumeRes.cancelled) {
      try {
        localCtx.close();
      } catch (e) {
        // ignore
      }
      return { ready: false, cancelled: true };
    }
  }
  if (!resumeRes.ok) {
    try {
      localCtx.close();
    } catch (e) {
      // ignore
    }
    throw new Error(resumeRes.error);
  }

  if (!isValid()) {
    try {
      localCtx.close();
    } catch (e) {
      // ignore
    }
    return { ready: false, cancelled: true };
  }

  ctxPlay = localCtx;
  attachPlaybackContextListeners(ctxPlay, capGen, capId);
  if (!wantMedia) {
    const initialSink = readContextSinkId(ctxPlay);
    if (initialSink !== null) effectiveSinkId = initialSink;
    sinkSupported = typeof ctxPlay.setSinkId === "function";
  } else {
    sinkSupported = Boolean(playAudioEl && typeof playAudioEl.setSinkId === "function");
  }

  sourcePlayNode = ctxPlay.createMediaStreamSource(stream);
  playGain = ctxPlay.createGain();
  directGain = ctxPlay.createGain();
  softClipPreGain = ctxPlay.createGain();
  softClipPreGain.gain.value = 1 / MAX_VOLUME;
  softClipper = ctxPlay.createWaveShaper();
  softClipper.curve = createSoftClipCurve(65537);
  softClipper.oversample = "2x";
  limiterWetGain = ctxPlay.createGain();
  outputBusGain = ctxPlay.createGain();
  // Start muted until sink & running state are verified (H-B).
  outputBusGain.gain.value = 0;

  // Dual-branch graph: pure bypass for <= 100%, 2x soft-clipper for > 100%.
  sourcePlayNode.connect(playGain);
  playGain.connect(directGain);
  directGain.connect(outputBusGain);

  playGain.connect(softClipPreGain);
  softClipPreGain.connect(softClipper);
  softClipper.connect(limiterWetGain);
  limiterWetGain.connect(outputBusGain);

  applyGain(true);
  updatePlayChannelConfig();
  ensureDeviceChangeListener(capGen, capId);
  return { ready: true, sinkFallbackFromInit };
}

async function ensureAndConnectPlayback(capGen, capId, isValid, registerCancel) {
  if (!playThroughEnabled || !stream) return { ok: true };

  // M4: Always attach devicechange listener before playback init so hot-replug recovers initial failures.
  ensureDeviceChangeListener(capGen, capId);

  const totalDeadlineMs = Date.now() + PLAYBACK_INIT_TIMEOUT_MS;
  const mode = normalizeOutputMode(requestedOutputMode);
  const graphRes = await ensurePlaybackGraph(
    capGen,
    capId,
    isValid,
    registerCancel,
    totalDeadlineMs,
    mode
  );
  if (!graphRes || !graphRes.ready || !isValid()) return makeTaskCancelled();

  muteOutputForSafety();
  playbackReady = false;
  disconnectOutputStage();

  if (mode === "media" && playAudioEl) {
    // M3: Reserve PLAYBACK_FALLBACK_RESERVE_MS inside total init budget for Web Audio fallback.
    const mediaDeadlineMs = Math.min(
      totalDeadlineMs,
      Math.max(Date.now() + 250, totalDeadlineMs - PLAYBACK_FALLBACK_RESERVE_MS)
    );
    const dest = ensurePlayMediaDest();
    if (!dest || !isValid()) return makeTaskCancelled();

    const resumeRes = await ensureContextRunning(ctxPlay, mediaDeadlineMs, isValid, registerCancel);
    if (resumeRes.cancelled) return makeTaskCancelled();
    if (!resumeRes.ok) {
      activeOutputMode = "media";
      playbackReady = false;
      playbackError = resumeRes.error;
      reportFor(capGen, capId, {
        playbackReady,
        playbackError,
        playbackInfo: buildPlaybackInfo(),
      });
      return makeTaskFailure(resumeRes.error, true);
    }

    outputBusGain.connect(dest);
    activeOutputSinkKind = "media";
    activeOutputMode = "media";
    playAudioEl.volume = 1.0;
    playAudioEl.muted = true;
    playAudioEl.srcObject = dest.stream;

    const sinkRes = await applySinkToTarget(
      playAudioEl,
      requestedSinkId,
      isValid,
      registerCancel,
      capGen,
      capId,
      mediaDeadlineMs
    );
    if (!isValid() || sinkRes.cancelled) {
      disconnectOutputStage();
      return makeTaskCancelled();
    }
    if (!sinkRes.ok) {
      disconnectOutputStage();
      activeOutputMode = "media";
      playbackReady = false;
      playbackError = sinkRes.error;
      reportFor(capGen, capId, {
        playbackReady,
        playbackError,
        playbackInfo: buildPlaybackInfo(),
      });
      return makeTaskFailure(sinkRes.error, sinkRes.retryable !== false);
    }

    const playAttemptId = ++mediaPlayAttemptSeq;
    activeMediaPlayAttemptId = playAttemptId;
    activeMediaElBound = true;
    mediaPlayPending = true;

    try {
      let playPromise;
      try {
        playPromise = playAudioEl.play();
      } catch (syncErr) {
        playPromise = Promise.reject(syncErr);
      }
      await runWithDeadline(playPromise, mediaDeadlineMs, "playAudioEl.play", registerCancel);
      if (playAttemptId === activeMediaPlayAttemptId) mediaPlayPending = false;
      if (!isValid() || playAttemptId !== activeMediaPlayAttemptId || !activeMediaElBound) {
        disconnectOutputStage();
        return makeTaskCancelled();
      }
      // H-C2: Re-verify ctxPlay is still running after async play() settles.
      const postResumeRes = await ensureContextRunning(
        ctxPlay,
        totalDeadlineMs,
        isValid,
        registerCancel
      );
      if (postResumeRes.cancelled) {
        disconnectOutputStage();
        return makeTaskCancelled();
      }
      if (!postResumeRes.ok) {
        disconnectOutputStage();
        activeOutputMode = "media";
        playbackReady = false;
        playbackError = postResumeRes.error;
        reportFor(capGen, capId, {
          playbackReady,
          playbackError,
          playbackInfo: buildPlaybackInfo(),
        });
        return makeTaskFailure(postResumeRes.error, true);
      }
      if (!isValid() || sinkOwnershipUncertain || hasPendingSinkOp(playAudioEl)) {
        return makeTaskCancelled();
      }
      unmuteOutputBus();
      playAudioEl.muted = false;
      activeOutputMode = "media";
      playbackReady = true;
      playbackError = null;
      updatePlayChannelConfig();
      reportFor(capGen, capId, {
        playbackReady,
        playbackError,
        playbackInfo: buildPlaybackInfo(),
      });
      return sinkRes.fallback ? { ok: true, degraded: true } : { ok: true };
    } catch (err) {
      if (playAttemptId === activeMediaPlayAttemptId) mediaPlayPending = false;
      const superseded =
        !isValid() ||
        isCancelledError(err) ||
        playAttemptId !== activeMediaPlayAttemptId ||
        !activeMediaElBound;
      const intentionalOrAbort =
        superseded || (err && (err.name === "AbortError" || err.code === 20));

      disconnectOutputStage();

      if (intentionalOrAbort) {
        if (superseded) {
          return makeTaskCancelled(errorMessage(err));
        }
        playbackReady = false;
        playbackError = errorMessage(err);
        reportFor(capGen, capId, {
          playbackReady,
          playbackError,
          playbackInfo: buildPlaybackInfo(),
        });
        return makeTaskFailure(playbackError, true);
      }

      console.warn("Media pipeline playback failed, falling back to Web Audio:", err);
      const fallbackNote = `媒体回放失败，已回退 Web Audio: ${errorMessage(err)}`;
      const fallbackDeadlineMs = Math.max(
        totalDeadlineMs,
        Date.now() + PLAYBACK_FALLBACK_RESERVE_MS
      );
      return await connectWebAudioStage(
        capGen,
        capId,
        isValid,
        registerCancel,
        fallbackDeadlineMs,
        fallbackNote,
        false
      );
    }
  }

  return await connectWebAudioStage(
    capGen,
    capId,
    isValid,
    registerCancel,
    totalDeadlineMs,
    null,
    graphRes.sinkFallbackFromInit
  );
}

async function connectWebAudioStage(
  capGen,
  capId,
  isValid,
  registerCancel,
  deadlineMs,
  fallbackNote,
  sinkFallbackFromInit = false
) {
  if (!ctxPlay || !outputBusGain || !isValid()) return makeTaskCancelled();

  muteOutputForSafety();
  const targetSink = sinkFallbackFromInit ? "" : requestedSinkId;
  const sinkRes = await applySinkToTarget(
    ctxPlay,
    targetSink,
    isValid,
    registerCancel,
    capGen,
    capId,
    deadlineMs
  );
  if (!isValid() || sinkRes.cancelled) return makeTaskCancelled();

  if (!sinkRes.ok) {
    disconnectOutputStage();
    activeOutputMode = "webaudio";
    playbackReady = false;
    playbackError = sinkRes.error;
    reportFor(capGen, capId, {
      playbackReady,
      playbackError,
      playbackInfo: buildPlaybackInfo(),
    });
    return makeTaskFailure(sinkRes.error, sinkRes.retryable !== false);
  }

  if (sinkFallbackFromInit && requestedSinkId) {
    effectiveSinkId = "";
    sinkFallback = true;
  }

  const resumeRes = await ensureContextRunning(ctxPlay, deadlineMs, isValid, registerCancel);
  if (resumeRes.cancelled) return makeTaskCancelled();
  if (!resumeRes.ok) {
    disconnectOutputStage();
    activeOutputMode = "webaudio";
    playbackReady = false;
    playbackError = resumeRes.error;
    reportFor(capGen, capId, {
      playbackReady,
      playbackError,
      playbackInfo: buildPlaybackInfo(),
    });
    return makeTaskFailure(resumeRes.error, true);
  }

  // Guarantee single connected output sink.
  if (!isValid() || sinkOwnershipUncertain || hasPendingSinkOp(ctxPlay)) return makeTaskCancelled();
  disconnectOutputStage();
  outputBusGain.connect(ctxPlay.destination);
  unmuteOutputBus();
  activeOutputSinkKind = "webaudio";
  activeOutputMode = "webaudio";
  updatePlayChannelConfig();

  playbackReady = true;
  playbackError = fallbackNote || null;
  reportFor(capGen, capId, {
    playbackReady,
    playbackError,
    playbackInfo: buildPlaybackInfo(),
  });
  const degraded = Boolean(sinkFallback || fallbackNote);
  return degraded ? { ok: true, degraded: true } : { ok: true };
}

async function applyRequestedSinkTask(capGen, capId, isValid, registerCancel, isRecheck = false) {
  if (!playThroughEnabled || !stream) return { ok: true };
  ensureDeviceChangeListener(capGen, capId);
  if (!ctxPlay || !outputBusGain || activeOutputSinkKind === "none") {
    return ensureAndConnectPlayback(capGen, capId, isValid, registerCancel);
  }
  // H-B: Mute immediately at the start of every sink switch/reconcile task.
  muteOutputForSafety();
  playbackReady = false;
  const deadlineMs = Date.now() + PLAYBACK_INIT_TIMEOUT_MS;
  const targetObj = activeOutputSinkKind === "media" ? playAudioEl : ctxPlay;
  const sinkRes = await applySinkToTarget(
    targetObj,
    requestedSinkId,
    isValid,
    registerCancel,
    capGen,
    capId,
    deadlineMs,
    isRecheck
  );
  if (!isValid() || sinkRes.cancelled) return makeTaskCancelled();

  if (!sinkRes.ok) {
    muteOutputForSafety();
    playbackReady = false;
    playbackError = sinkRes.error;
    reportFor(capGen, capId, {
      playbackReady,
      playbackError,
      playbackInfo: buildPlaybackInfo(),
    });
    return makeTaskFailure(sinkRes.error, sinkRes.retryable !== false);
  }

  // H-C: Verify processing context is running in BOTH webaudio and media modes.
  const resumeRes = await ensureContextRunning(ctxPlay, deadlineMs, isValid, registerCancel);
  if (resumeRes.cancelled) return makeTaskCancelled();
  if (!resumeRes.ok) {
    muteOutputForSafety();
    playbackReady = false;
    playbackError = resumeRes.error;
    reportFor(capGen, capId, {
      playbackReady,
      playbackError,
      playbackInfo: buildPlaybackInfo(),
    });
    return makeTaskFailure(resumeRes.error, true);
  }

  if (!isValid() || sinkOwnershipUncertain || hasPendingSinkOp(targetObj)) {
    return makeTaskCancelled();
  }
  unmuteOutputBus();
  if (activeOutputSinkKind === "media" && playAudioEl) {
    playAudioEl.muted = false;
  }
  updatePlayChannelConfig();
  playbackReady = true;
  playbackError = null;
  reportFor(capGen, capId, {
    playbackReady,
    playbackError,
    playbackInfo: buildPlaybackInfo(),
  });
  return sinkRes.fallback ? { ok: true, degraded: true } : { ok: true };
}

async function recoverPlaybackContext(capGen, capId, isValid, registerCancel) {
  if (!playThroughEnabled || !stream || !isValid()) return makeTaskCancelled();
  const res = await applyRequestedSinkTask(capGen, capId, isValid, registerCancel, true);
  if (res && (res.ok || res.cancelled)) return res;
  if (!isValid() || !playThroughEnabled || !stream) return makeTaskCancelled();
  teardownPlaybackGraph(true);
  return await ensureAndConnectPlayback(capGen, capId, isValid, registerCancel);
}

async function handleDeviceChange(capGen, capId, isValid, registerCancel) {
  if (!playThroughEnabled || !stream || !isValid()) return makeTaskCancelled();
  return await applyRequestedSinkTask(capGen, capId, isValid, registerCancel, true);
}

// ── Capture lifecycle (H1: ASR/WS never blocked by playback; M-D: ASR health) ──
async function verifyCaptureContextRunning(ctx, capGen, capId) {
  if (!ctx || capGen !== captureGeneration || capId !== captureId) return;
  if (ctx.state === "running") {
    captureResumePending = false;
    if (captureError && captureErrorKind === "ctx") {
      captureError = null;
      captureErrorKind = null;
      captureStatus = ws && ws.readyState === WebSocket.OPEN ? "streaming" : "reconnecting";
      reportFor(capGen, capId, {
        status: captureStatus,
        wsConnected: Boolean(ws && ws.readyState === WebSocket.OPEN),
        error: null,
      });
    }
    return;
  }
  if (typeof ctx.resume === "function") {
    captureResumePending = true;
    try {
      await runWithGuard(ctx.resume(), ASR_RESUME_TIMEOUT_MS, "ctxCap.resume");
    } catch (err) {
      if (capGen !== captureGeneration || capId !== captureId) return;
      captureResumePending = false;
      captureError = `采集上下文恢复失败: ${errorMessage(err)}`;
      captureErrorKind = "ctx";
      captureStatus = "error";
      reportFor(capGen, capId, { status: "error", error: captureError });
      return;
    } finally {
      if (capGen === captureGeneration && capId === captureId) {
        captureResumePending = false;
      }
    }
  }
  if (capGen !== captureGeneration || capId !== captureId) return;
  if (ctx.state !== "running") {
    captureError = `采集上下文未运行 (${ctx.state})`;
    captureErrorKind = "ctx";
    captureStatus = "error";
    reportFor(capGen, capId, { status: "error", error: captureError });
    return;
  }
  if (captureError && captureErrorKind === "ctx") {
    captureError = null;
    captureErrorKind = null;
    captureStatus = ws && ws.readyState === WebSocket.OPEN ? "streaming" : "reconnecting";
    reportFor(capGen, capId, {
      status: captureStatus,
      wsConnected: Boolean(ws && ws.readyState === WebSocket.OPEN),
      error: null,
    });
  }
}

async function start(streamId, meta) {
  // NEW-5: Increment and capture generation synchronously BEFORE awaiting teardown().
  const myCapGen = ++captureGeneration;
  await teardown(myCapGen);
  if (myCapGen !== captureGeneration) {
    return { ok: false, error: "Capture superseded" };
  }
  const myCapId = meta.captureId;
  captureId = myCapId;
  captureStatus = "starting";
  captureError = null;
  captureErrorKind = null;
  captureResumePending = false;
  previouslySeenSinks.clear();
  currentPort = Number(meta.port) || 8799;
  playThroughEnabled = meta.playThrough === true;
  requestedOutputMode = normalizeOutputMode(meta.outputMode);
  activeOutputMode = requestedOutputMode;
  requestedSinkId = normalizeSinkId(meta.sinkId);
  effectiveSinkId = "";
  sinkSupported = false;
  sinkFallback = false;
  sinkOwnershipUncertain = false;
  playbackReady = false;
  playbackError = null;
  userVolume = clampVolume(meta.volume, 0.9);
  isBoostBranchActive = userVolume > 1.0;
  ttsMuted = false;
  hello = {
    title: meta.title || "",
    url: meta.url || "",
    tabId: meta.tabId || null,
    sampleRate: 16000,
  };

  let localStream = null;
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
      },
    });
  } catch (err) {
    if (myCapGen === captureGeneration) {
      const msg = errorMessage(err);
      captureStatus = "error";
      captureError = msg;
      reportFor(myCapGen, myCapId, { status: "error", wsConnected: false, error: msg });
      await teardown();
    }
    return { ok: false, error: errorMessage(err) };
  }

  if (myCapGen !== captureGeneration) {
    localStream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch (e) {
        // ignore
      }
    });
    return { ok: false, error: "Capture superseded" };
  }

  stream = localStream;
  for (const track of stream.getAudioTracks()) {
    track.addEventListener("ended", () => {
      if (myCapGen !== captureGeneration || myCapId !== captureId) return;
      captureStatus = "stopped";
      reportFor(myCapGen, myCapId, { status: "stopped", wsConnected: false });
      teardown();
    });
  }

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let localCtxCap = null;
  try {
    // ── 16kHz ASR capture path: AudioWorklet -> WebSocket ──
    localCtxCap = new AudioCtx({ sampleRate: 16000 });
    await localCtxCap.audioWorklet.addModule("capture_worklet.js");
  } catch (err) {
    if (localCtxCap) {
      try {
        localCtxCap.close();
      } catch (e) {
        // ignore
      }
    }
    if (myCapGen === captureGeneration) {
      const msg = errorMessage(err);
      captureStatus = "error";
      captureError = msg;
      reportFor(myCapGen, myCapId, { status: "error", wsConnected: false, error: msg });
      await teardown();
    }
    return { ok: false, error: errorMessage(err) };
  }

  if (myCapGen !== captureGeneration) {
    try {
      localCtxCap.close();
    } catch (e) {
      // ignore
    }
    return { ok: false, error: "Capture superseded" };
  }

  ctxCap = localCtxCap;
  ctxCap.onstatechange = () => {
    if (ctxCap !== localCtxCap || myCapGen !== captureGeneration || myCapId !== captureId) return;
    if (localCtxCap.state === "running" && captureError && captureErrorKind === "ctx") {
      captureError = null;
      captureErrorKind = null;
      captureStatus = ws && ws.readyState === WebSocket.OPEN ? "streaming" : "reconnecting";
      reportFor(myCapGen, myCapId, {
        status: captureStatus,
        wsConnected: Boolean(ws && ws.readyState === WebSocket.OPEN),
        error: null,
      });
    } else if (
      localCtxCap.state === "suspended" &&
      (captureStatus === "streaming" || captureStatus === "reconnecting") &&
      captureErrorKind !== "worklet"
    ) {
      // NEW-4: Attempt bounded ctxCap.resume() recovery before reporting fatal capture error.
      if (!captureResumePending) {
        verifyCaptureContextRunning(localCtxCap, myCapGen, myCapId);
      }
    }
  };

  sourceCapNode = ctxCap.createMediaStreamSource(stream);
  workletNode = new AudioWorkletNode(ctxCap, "capture-processor", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
  });
  workletNode.onprocessorerror = () => {
    if (myCapGen !== captureGeneration || myCapId !== captureId) return;
    captureError = "AudioWorklet 采集处理器异常";
    captureErrorKind = "worklet";
    captureStatus = "error";
    reportFor(myCapGen, myCapId, { status: "error", error: captureError });
  };
  workletNode.port.onmessage = (e) => {
    if (myCapGen !== captureGeneration) return;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(e.data);
      } catch (err) {
        // ignore send errors; onclose will reconnect
      }
    }
  };

  muteGain = ctxCap.createGain();
  muteGain.gain.value = 0;
  sourceCapNode.connect(workletNode);
  workletNode.connect(muteGain);
  muteGain.connect(ctxCap.destination);

  // H1: Connect 16kHz ASR WebSocket immediately BEFORE initializing optional playback.
  captureStatus = "streaming";
  connectWS(myCapGen, myCapId);
  // M-D: Resume/verify capture context non-blocking so WS is never delayed while failures surface.
  verifyCaptureContextRunning(ctxCap, myCapGen, myCapId);

  reportFor(myCapGen, myCapId, {
    status: "streaming",
    wsConnected: Boolean(ws && ws.readyState === WebSocket.OPEN),
    title: hello.title,
    url: hello.url,
    error: captureError,
    playbackReady: false,
    playbackError: null,
    playbackInfo: null,
    ttsMuted,
  });

  if (playThroughEnabled) {
    enqueueOutputTask(myCapGen, myCapId, (isValid, registerCancel) =>
      ensureAndConnectPlayback(myCapGen, myCapId, isValid, registerCancel)
    );
  }

  return { ok: true };
}

function connectWS(capGen = captureGeneration, capId = captureId) {
  if (capGen !== captureGeneration || capId === null || capId !== captureId) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (!stream) return;
  const url = "ws://127.0.0.1:" + currentPort + "/";
  let connection;
  try {
    connection = new WebSocket(url);
  } catch (e) {
    scheduleReconnect(capGen, capId);
    return;
  }
  ws = connection;
  connection.binaryType = "arraybuffer";
  connection.onopen = () => {
    if (capGen !== captureGeneration || connection !== ws) return;
    if (!captureError) captureStatus = "streaming";
    try {
      connection.send(JSON.stringify({ type: "hello", ...hello }));
    } catch (e) {
      // ignore
    }
    reportFor(capGen, capId, {
      status: captureError ? "error" : "streaming",
      wsConnected: true,
      title: hello.title,
      url: hello.url,
      error: captureError,
    });
  };
  connection.onmessage = (event) => {
    if (capGen !== captureGeneration || connection !== ws || typeof event.data !== "string") return;
    try {
      const msg = JSON.parse(event.data);
      if (msg && msg.type === "set_tts_mute" && typeof msg.muted === "boolean") {
        setTtsMuted(msg.muted, capGen, capId);
      }
    } catch (e) {
      // ignore malformed control frames
    }
  };
  connection.onclose = () => {
    if (capGen !== captureGeneration || connection !== ws) return;
    if (!captureError) captureStatus = "reconnecting";
    setTtsMuted(false, capGen, capId);
    reportFor(capGen, capId, {
      status: captureError ? "error" : "reconnecting",
      wsConnected: false,
      title: hello.title,
      url: hello.url,
      error: captureError,
    });
    scheduleReconnect(capGen, capId);
  };
  connection.onerror = () => {
    if (capGen !== captureGeneration || connection !== ws) return;
    try {
      connection.close();
    } catch (e) {
      // ignore
    }
  };
}

function scheduleReconnect(capGen = captureGeneration, capId = captureId) {
  if (reconnectTimer || !stream || capGen !== captureGeneration || capId !== captureId) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (capGen !== captureGeneration || capId !== captureId) return;
    connectWS(capGen, capId);
  }, 2000);
}

async function teardown(preserveGen = null) {
  // Invalidate all in-flight capture and playback tasks FIRST (H2).
  if (preserveGen === null) {
    captureGeneration++;
  }
  outputGeneration++;
  cancelActiveOutputWaits();

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (ws) {
    const oldWs = ws;
    ws = null;
    try {
      oldWs.onopen = oldWs.onclose = oldWs.onerror = oldWs.onmessage = null;
      oldWs.close();
    } catch (e) {
      // ignore
    }
  }

  if (workletNode) {
    try {
      workletNode.onprocessorerror = null;
      workletNode.port.onmessage = null;
      workletNode.disconnect();
    } catch (e) {
      // ignore
    }
    workletNode = null;
  }
  if (muteGain) {
    try {
      muteGain.disconnect();
    } catch (e) {
      // ignore
    }
    muteGain = null;
  }

  // Keep physical playback muted; do NOT call setTtsMuted(false) before disconnecting (M4).
  teardownPlaybackGraph(false);

  if (sourceCapNode) {
    try {
      sourceCapNode.disconnect();
    } catch (e) {
      // ignore
    }
    sourceCapNode = null;
  }

  if (stream) {
    const oldStream = stream;
    stream = null;
    oldStream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch (e) {
        // ignore
      }
    });
  }

  if (ctxCap) {
    const oldCap = ctxCap;
    ctxCap = null;
    try {
      oldCap.onstatechange = null;
    } catch (e) {
      // ignore
    }
    try {
      const p = oldCap.close();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (e) {
      // ignore
    }
  }

  ttsMuted = false;
  captureError = null;
  captureErrorKind = null;
  captureResumePending = false;
  previouslySeenSinks.clear();
  captureStatus = "idle";
  captureId = null;
}
