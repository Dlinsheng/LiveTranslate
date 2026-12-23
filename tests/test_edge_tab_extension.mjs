// Standalone Node.js test & simulation suite for edge_tab_extension.
// Uses only built-in Node modules (no npm dependencies).
// Covers the Shared Protocol Contract and all 13 audit findings (H1-H3, M1-M6, L1-L4)
// plus the 16kHz ASR capture_worklet.js and set_tts_mute protocol.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const EXT_DIR = path.join(ROOT, "edge_tab_extension");

function readExt(name) {
  return fs.readFileSync(path.join(EXT_DIR, name), "utf8");
}

function extExists(name) {
  return fs.existsSync(path.join(EXT_DIR, name));
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(ticks = 20) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

function makeAbortError(msg = "The play() request was interrupted") {
  const err = new Error(msg);
  err.name = "AbortError";
  return err;
}

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map();

  function setTimeoutFake(fn, delay = 0, ...args) {
    const id = nextId++;
    tasks.set(id, { id, at: now + Math.max(0, Number(delay) || 0), fn, args, interval: null });
    return id;
  }

  function clearTimeoutFake(id) {
    tasks.delete(id);
  }

  function setIntervalFake(fn, delay = 0, ...args) {
    const id = nextId++;
    const step = Math.max(1, Number(delay) || 1);
    tasks.set(id, { id, at: now + step, fn, args, interval: step });
    return id;
  }

  function clearIntervalFake(id) {
    tasks.delete(id);
  }

  async function advance(ms) {
    const target = now + ms;
    let guard = 0;
    while (guard++ < 500) {
      let earliest = null;
      for (const task of tasks.values()) {
        if (task.at <= target && (!earliest || task.at < earliest.at)) {
          earliest = task;
        }
      }
      if (!earliest) break;
      now = earliest.at;
      if (earliest.interval !== null) {
        earliest.at = now + earliest.interval;
      } else {
        tasks.delete(earliest.id);
      }
      earliest.fn(...earliest.args);
      await flushMicrotasks(12);
    }
    now = target;
    await flushMicrotasks(12);
  }

  return {
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    setInterval: setIntervalFake,
    clearInterval: clearIntervalFake,
    advance,
    getNow: () => now,
    pendingCount: () => tasks.size,
  };
}

function createFakeDate(timers, baseEpoch = 1_700_000_000_000) {
  function FakeDate(...args) {
    if (!(this instanceof FakeDate)) {
      return new Date(baseEpoch + timers.getNow()).toString();
    }
    if (args.length === 0) return new Date(baseEpoch + timers.getNow());
    return new Date(...args);
  }
  FakeDate.now = () => baseEpoch + timers.getNow();
  FakeDate.parse = Date.parse;
  FakeDate.UTC = Date.UTC;
  FakeDate.prototype = Date.prototype;
  return FakeDate;
}

function createFakeEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const evt = typeof event === "string" ? { type: event } : event;
      const set = listeners.get(evt.type);
      if (set) {
        for (const fn of [...set]) fn(evt);
      }
      const prop = this["on" + evt.type];
      if (typeof prop === "function") prop(evt);
    },
    _listenerCount(type) {
      const fromMap = listeners.get(type)?.size || 0;
      const fromProp = typeof this["on" + type] === "function" ? 1 : 0;
      return fromMap + fromProp;
    },
  };
}

function createFakeAudioParam(name, initialValue, getNow) {
  const events = [];
  let current = initialValue;
  return {
    name,
    events,
    get value() {
      return current;
    },
    set value(v) {
      current = v;
      events.push({ op: "set", value: v, time: getNow() });
    },
    setValueAtTime(v, t) {
      current = v;
      events.push({ op: "setValueAtTime", value: v, time: t });
    },
    linearRampToValueAtTime(v, t) {
      current = v;
      events.push({ op: "linearRampToValueAtTime", value: v, time: t });
    },
    exponentialRampToValueAtTime(v, t) {
      current = v;
      events.push({ op: "exponentialRampToValueAtTime", value: v, time: t });
    },
    setTargetAtTime(v, t, tc) {
      current = v;
      events.push({ op: "setTargetAtTime", value: v, time: t, tc });
    },
    cancelScheduledValues(t) {
      events.push({ op: "cancelScheduledValues", time: t });
    },
    cancelAndHoldAtTime(t) {
      events.push({ op: "cancelAndHoldAtTime", time: t });
    },
    getLastTarget() {
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i];
        if (e.op === "set" || e.op === "setValueAtTime" || e.op === "linearRampToValueAtTime" || e.op === "setTargetAtTime") {
          return e.value;
        }
      }
      return current;
    },
  };
}

function createOffscreenEnv(options = {}) {
  const timers = createFakeTimers();
  const messages = [];
  const runtimeListeners = [];
  const wsInstances = [];
  const audioContexts = [];
  const workletNodes = [];
  const mediaDestNodes = [];
  const constantSources = [];
  let deviceList = options.devices
    ? options.devices.map((d) => ({ ...d }))
    : [
        { kind: "audiooutput", deviceId: "default", label: "Default" },
        { kind: "audiooutput", deviceId: "phones", label: "USB Headphones" },
        { kind: "audiooutput", deviceId: "dac-b", label: "USB DAC B" },
      ];
  let currentAudioTime = 0;

  const hooks = {
    onCtxPlayResume: options.onCtxPlayResume || null,
    onCtxPlaySetSinkId: options.onCtxPlaySetSinkId || null,
    onCtxPlayCtor: options.onCtxPlayCtor || null,
    onAudioElPlay: options.onAudioElPlay || null,
    onAudioElSetSinkId: options.onAudioElSetSinkId || null,
    audioCtxSupportsSetSinkId: options.audioCtxSupportsSetSinkId !== false,
    audioElSupportsSetSinkId: options.audioElSupportsSetSinkId !== false,
    supportsCancelAndHold: options.supportsCancelAndHold !== false,
    enumerateThrows: options.enumerateThrows || false,
    initialMaxChannelCount: options.initialMaxChannelCount || 2,
    initialSampleRate: options.initialSampleRate || 48000,
    trackChannels: options.trackChannels || 2,
    setSinkIdRejectsFor: options.setSinkIdRejectsFor || null,
    wsAutoOpen: options.wsAutoOpen !== false,
  };

  function makeNode(kind, ctx) {
    const node = {
      kind,
      ctx,
      outputs: new Set(),
      inputs: new Set(),
      channelCount: 2,
      channelInterpretation: "speakers",
      connect(dest) {
        this.outputs.add(dest);
        dest?.inputs?.add?.(this);
        return dest;
      },
      disconnect(dest) {
        if (dest === undefined) {
          for (const d of this.outputs) d?.inputs?.delete?.(this);
          this.outputs.clear();
        } else {
          this.outputs.delete(dest);
          dest?.inputs?.delete?.(this);
        }
      },
    };
    return node;
  }

  class FakeAudioContext {
    constructor(cfg = {}) {
      this.config = { ...cfg };
      this.sampleRate = cfg.sampleRate || hooks.initialSampleRate;
      this.state = cfg.sampleRate === 16000 ? "running" : "suspended";
      this.sinkId = typeof cfg.sinkId === "string" ? cfg.sinkId : "";
      this.closed = false;
      this.resumeCalls = 0;
      this.setSinkIdCalls = [];
      this.onerror = null;
      this.onstatechange = null;
      this.onsinkchange = null;
      const target = createFakeEventTarget();
      this.addEventListener = target.addEventListener.bind(target);
      this.removeEventListener = target.removeEventListener.bind(target);
      this.dispatchEvent = (evt) => {
        const type = typeof evt === "string" ? evt : evt.type;
        const prop = this["on" + type];
        if (typeof prop === "function") prop(typeof evt === "string" ? { type } : evt);
        target.dispatchEvent(evt);
      };
      this._listenerCount = (type) => {
        const propCount = typeof this["on" + type] === "function" ? 1 : 0;
        return target._listenerCount(type) + propCount;
      };
      this.destination = {
        kind: "destination",
        ctx: this,
        inputs: new Set(),
        maxChannelCount: hooks.initialMaxChannelCount,
        channelCount: Math.min(2, hooks.initialMaxChannelCount),
        channelInterpretation: "speakers",
      };
      this.nodes = [];
      this.audioWorklet = {
        addModule: async (url) => {
          this.loadedWorklet = url;
        },
      };
      if (this.sampleRate !== 16000 && hooks.onCtxPlayCtor) {
        hooks.onCtxPlayCtor(cfg, this);
      }
      audioContexts.push(this);
    }

    get currentTime() {
      return currentAudioTime;
    }

    async resume() {
      this.resumeCalls++;
      if (this.sampleRate !== 16000 && hooks.onCtxPlayResume) {
        const res = await hooks.onCtxPlayResume(this);
        if (this.state === "suspended") this.state = "running";
        return res;
      }
      this.state = "running";
    }

    async close() {
      this.closed = true;
      this.state = "closed";
    }

    createMediaStreamSource(stream) {
      const n = makeNode("MediaStreamAudioSourceNode", this);
      n.stream = stream;
      this.nodes.push(n);
      return n;
    }

    createGain() {
      const n = makeNode("GainNode", this);
      n.gain = createFakeAudioParam("gain", 1, () => currentAudioTime);
      if (!hooks.supportsCancelAndHold) {
        delete n.gain.cancelAndHoldAtTime;
      }
      this.nodes.push(n);
      return n;
    }

    createWaveShaper() {
      const n = makeNode("WaveShaperNode", this);
      n.curve = null;
      n.oversample = "none";
      this.nodes.push(n);
      return n;
    }

    createMediaStreamDestination() {
      const tracks = [];
      const track = {
        kind: "audio",
        stopped: false,
        readyState: "live",
        stop() {
          this.stopped = true;
          this.readyState = "ended";
        },
      };
      tracks.push(track);
      const n = makeNode("MediaStreamAudioDestinationNode", this);
      n.stream = {
        id: "dest-stream-" + (mediaDestNodes.length + 1),
        getTracks: () => tracks,
        getAudioTracks: () => tracks,
      };
      n._tracks = tracks;
      mediaDestNodes.push(n);
      this.nodes.push(n);
      return n;
    }

    createConstantSource() {
      const n = makeNode("ConstantSourceNode", this);
      n.offset = createFakeAudioParam("offset", 1, () => currentAudioTime);
      n.start = () => {};
      n.stop = () => {};
      constantSources.push(n);
      this.nodes.push(n);
      return n;
    }
  }

  if (hooks.audioCtxSupportsSetSinkId) {
    FakeAudioContext.prototype.setSinkId = async function (sinkId) {
      this.setSinkIdCalls.push(sinkId);
      if (hooks.onCtxPlaySetSinkId) {
        await hooks.onCtxPlaySetSinkId(sinkId, this);
        this.sinkId = sinkId;
        return;
      }
      if (hooks.setSinkIdRejectsFor && hooks.setSinkIdRejectsFor(sinkId, "ctx")) {
        throw new Error(`setSinkId failed for "${sinkId}"`);
      }
      this.sinkId = sinkId;
    };
  }

  class FakeAudioWorkletNode {
    constructor(ctx, name, opts) {
      Object.assign(this, makeNode("AudioWorkletNode", ctx));
      this.processorName = name;
      this.options = opts;
      this.port = { onmessage: null, postMessage() {} };
      workletNodes.push(this);
    }
  }

  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.binaryType = "";
      this.sent = [];
      this.closed = false;
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      wsInstances.push(this);
      if (hooks.wsAutoOpen) {
        queueMicrotask(() => {
          if (!this.closed && this.readyState === FakeWebSocket.CONNECTING) {
            this.readyState = FakeWebSocket.OPEN;
            this.onopen?.({});
          }
        });
      }
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.closed = true;
      this.readyState = FakeWebSocket.CLOSED;
    }
    _emitMessage(obj) {
      this.onmessage?.({ data: typeof obj === "string" ? obj : JSON.stringify(obj) });
    }
    _emitClose() {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({});
    }
  }

  const playAudioEl = {
    volume: 1,
    muted: false,
    paused: true,
    srcObject: null,
    sinkId: "",
    playCalls: 0,
    pauseCalls: 0,
    setSinkIdCalls: [],
    async play() {
      this.playCalls++;
      if (hooks.onAudioElPlay) {
        await hooks.onAudioElPlay(this);
      }
      this.paused = false;
    },
    pause() {
      this.pauseCalls++;
      this.paused = true;
    },
  };
  if (hooks.audioElSupportsSetSinkId) {
    playAudioEl.setSinkId = async function (sinkId) {
      this.setSinkIdCalls.push(sinkId);
      if (hooks.onAudioElSetSinkId) {
        await hooks.onAudioElSetSinkId(sinkId, this);
        this.sinkId = sinkId;
        return;
      }
      if (hooks.setSinkIdRejectsFor && hooks.setSinkIdRejectsFor(sinkId, "el")) {
        throw new Error(`el.setSinkId failed for "${sinkId}"`);
      }
      this.sinkId = sinkId;
    };
  }

  const mediaDevicesTarget = createFakeEventTarget();
  const capturedStreams = [];

  const navigatorObj = {
    mediaDevices: {
      addEventListener: mediaDevicesTarget.addEventListener.bind(mediaDevicesTarget),
      removeEventListener: mediaDevicesTarget.removeEventListener.bind(mediaDevicesTarget),
      dispatchEvent: mediaDevicesTarget.dispatchEvent.bind(mediaDevicesTarget),
      async enumerateDevices() {
        if (hooks.enumerateThrows) throw new Error("enumerateDevices failed");
        return deviceList.map((d) => ({ ...d }));
      },
      async getUserMedia() {
        const trackTarget = createFakeEventTarget();
        const track = {
          kind: "audio",
          stopped: false,
          readyState: "live",
          getSettings: () => ({ channelCount: hooks.trackChannels, sampleRate: 48000 }),
          addEventListener: trackTarget.addEventListener.bind(trackTarget),
          removeEventListener: trackTarget.removeEventListener.bind(trackTarget),
          stop() {
            this.stopped = true;
            this.readyState = "ended";
          },
          _end() {
            this.readyState = "ended";
            trackTarget.dispatchEvent("ended");
          },
        };
        const stream = {
          getTracks: () => [track],
          getAudioTracks: () => [track],
          _track: track,
        };
        capturedStreams.push(stream);
        return stream;
      },
    },
  };

  const chromeObj = {
    runtime: {
      onMessage: {
        addListener(fn) {
          runtimeListeners.push(fn);
        },
      },
      async sendMessage(msg) {
        messages.push(JSON.parse(JSON.stringify(msg)));
        return { ok: true };
      },
    },
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    document: {
      getElementById(id) {
        return id === "playAudio" ? playAudioEl : null;
      },
    },
    window: {
      AudioContext: FakeAudioContext,
    },
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
    WebSocket: FakeWebSocket,
    navigator: navigatorObj,
    chrome: chromeObj,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    Float32Array,
    ArrayBuffer,
    Math,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Set,
    Map,
    JSON,
    Error,
    Promise,
    Date: createFakeDate(timers),
    RegExp,
    queueMicrotask,
  };
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(readExt("offscreen.js"), ctx, { filename: "offscreen.js" });

  function dispatchMessage(msg) {
    return new Promise((resolve) => {
      let replied = false;
      const sendResponse = (resp) => {
        replied = true;
        resolve(resp);
      };
      for (const listener of runtimeListeners) {
        const isAsync = listener(msg, {}, sendResponse);
        if (!isAsync && !replied) resolve(undefined);
      }
    });
  }

  function getPlayCtx() {
    for (let i = audioContexts.length - 1; i >= 0; i--) {
      if (audioContexts[i].sampleRate !== 16000) return audioContexts[i];
    }
    return null;
  }

  function getCapCtx() {
    for (let i = audioContexts.length - 1; i >= 0; i--) {
      if (audioContexts[i].sampleRate === 16000) return audioContexts[i];
    }
    return null;
  }

  function getActiveOutputs() {
    const playCtx = getPlayCtx();
    if (!playCtx) return [];
    const active = [];
    const visited = new Set();

    function reach(startNode, target) {
      visited.clear();
      const stack = [startNode];
      while (stack.length) {
        const cur = stack.pop();
        if (!cur || visited.has(cur)) continue;
        visited.add(cur);
        if (cur === target) return true;
        if (cur.outputs) {
          for (const next of cur.outputs) stack.push(next);
        }
      }
      return false;
    }

    const src = playCtx.nodes.find((n) => n.kind === "MediaStreamAudioSourceNode");
    if (!src) return active;

    if (reach(src, playCtx.destination)) {
      active.push("webaudio");
    }
    for (const dest of mediaDestNodes) {
      if (dest.ctx === playCtx && reach(src, dest)) {
        if (!playAudioEl.paused && playAudioEl.srcObject === dest.stream) {
          active.push("media");
        }
      }
    }
    return active;
  }

  function getLatestInternalStatus(filterCaptureId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.action === "internalStatus") {
        if (filterCaptureId === undefined || m.captureId === filterCaptureId) {
          return m;
        }
      }
    }
    return null;
  }

  function getMergedState(captureId) {
    const merged = {};
    for (const m of messages) {
      if (m.action === "internalStatus" && m.captureId === captureId && m.state) {
        Object.assign(merged, m.state);
      }
    }
    return merged;
  }

  function setDevices(nextDevices) {
    deviceList = nextDevices.map((d) => ({ ...d }));
  }

  function setAudioTime(t) {
    currentAudioTime = t;
  }

  return {
    ctx,
    sandbox,
    timers,
    messages,
    wsInstances,
    audioContexts,
    workletNodes,
    mediaDestNodes,
    constantSources,
    playAudioEl,
    capturedStreams,
    navigatorObj,
    dispatchMessage,
    getPlayCtx,
    getCapCtx,
    getActiveOutputs,
    getLatestInternalStatus,
    getMergedState,
    setDevices,
    setAudioTime,
    triggerDeviceChange: () => mediaDevicesTarget.dispatchEvent("devicechange"),
  };
}

function createBackgroundEnv(options = {}) {
  const timers = createFakeTimers();
  const storageLocal = { ...(options.initialLocal || {}) };
  const storageSession = { ...(options.initialSession || {}) };
  const tabMap = new Map();
  for (const t of options.tabs || [{ id: 1, title: "Demo Tab", url: "https://example.com", audible: true, active: true, mutedInfo: { muted: false } }]) {
    tabMap.set(t.id, { ...t, mutedInfo: { ...(t.mutedInfo || { muted: false }) } });
  }
  const runtimeListeners = [];
  const sentToOffscreen = [];
  const storageLocalWrites = [];
  const tabUpdates = [];
  let offscreenDocs = options.initialOffscreenDocs ? [...options.initialOffscreenDocs] : [];
  let offscreenExists = options.initialOffscreenExists ?? offscreenDocs.length > 0;
  let createDocCount = 0;
  let closeDocCount = 0;
  let uuidSeq = 1;

  const hooks = {
    onGetMediaStreamId: options.onGetMediaStreamId || (async () => "stream-1"),
    onCreateDocument: options.onCreateDocument || null,
    onCloseDocument: options.onCloseDocument || null,
    onOffscreenMessage: options.onOffscreenMessage || null,
    onSessionSet: options.onSessionSet || null,
    getContextsThrows: options.getContextsThrows || false,
    hasDocumentReturns: options.hasDocumentReturns ?? null,
    extId: options.extId || "ext-livetranslate-test",
  };

  const chromeObj = {
    runtime: {
      id: hooks.extId,
      onMessage: {
        addListener(fn) {
          runtimeListeners.push(fn);
        },
      },
      async getContexts(filter) {
        if (hooks.getContextsThrows) throw new Error("getContexts unavailable");
        if (filter?.contextTypes?.includes("OFFSCREEN_DOCUMENT")) {
          return offscreenExists ? (offscreenDocs.length ? offscreenDocs : [{ contextType: "OFFSCREEN_DOCUMENT" }]) : [];
        }
        return [];
      },
      async sendMessage(msg) {
        sentToOffscreen.push(JSON.parse(JSON.stringify(msg)));
        if (hooks.onOffscreenMessage) {
          return await hooks.onOffscreenMessage(msg);
        }
        if (msg.action === "pingOffscreen") {
          if (!offscreenExists) throw new Error("No offscreen document");
          return {
            ok: true,
            alive: true,
            state: {
              status: "streaming",
              wsConnected: true,
              ttsMuted: false,
              playbackReady: true,
              playbackError: null,
              playbackInfo: null,
            },
          };
        }
        return { ok: true };
      },
    },
    storage: {
      local: {
        async get(defaults) {
          const out = {};
          if (typeof defaults === "object" && defaults !== null) {
            for (const [k, v] of Object.entries(defaults)) {
              out[k] = Object.prototype.hasOwnProperty.call(storageLocal, k) ? storageLocal[k] : v;
            }
          }
          return out;
        },
        async set(obj) {
          storageLocalWrites.push(JSON.parse(JSON.stringify(obj)));
          Object.assign(storageLocal, obj);
        },
      },
      session: {
        async get(key) {
          if (typeof key === "string") {
            return { [key]: storageSession[key] ? JSON.parse(JSON.stringify(storageSession[key])) : undefined };
          }
          return JSON.parse(JSON.stringify(storageSession));
        },
        async set(obj) {
          if (hooks.onSessionSet) {
            await hooks.onSessionSet(obj);
          }
          for (const [k, v] of Object.entries(obj)) {
            storageSession[k] = JSON.parse(JSON.stringify(v));
          }
        },
      },
    },
    tabCapture: {
      async getMediaStreamId(opts) {
        return await hooks.onGetMediaStreamId(opts);
      },
    },
    tabs: {
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
      async query() {
        return Array.from(tabMap.values()).map((t) => ({
          ...t,
          mutedInfo: { ...t.mutedInfo },
        }));
      },
      async get(id) {
        const t = tabMap.get(id);
        if (!t) throw new Error("Tab not found: " + id);
        return { ...t, mutedInfo: { ...t.mutedInfo } };
      },
      async update(id, props) {
        tabUpdates.push({ id, props: { ...props } });
        const t = tabMap.get(id);
        if (t && Object.prototype.hasOwnProperty.call(props, "muted")) {
          t.mutedInfo = {
            muted: !!props.muted,
            extensionId: props.muted ? hooks.extId : undefined,
          };
        }
        return t;
      },
    },
    offscreen: {
      async hasDocument() {
        if (hooks.hasDocumentReturns !== null) return hooks.hasDocumentReturns;
        return offscreenExists;
      },
      async createDocument(opts) {
        createDocCount++;
        if (hooks.onCreateDocument) await hooks.onCreateDocument(opts);
        offscreenExists = true;
        offscreenDocs = [{ contextType: "OFFSCREEN_DOCUMENT" }];
      },
      async closeDocument() {
        closeDocCount++;
        if (hooks.onCloseDocument) await hooks.onCloseDocument();
        offscreenExists = false;
        offscreenDocs = [];
      },
    },
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    chrome: chromeObj,
    crypto: {
      randomUUID: () => "cap-" + uuidSeq++,
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Set,
    Map,
    JSON,
    Error,
    Promise,
    Math,
    Date: createFakeDate(timers),
    queueMicrotask,
  };
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(readExt("background.js"), ctx, { filename: "background.js" });

  function dispatchMessage(msg) {
    return new Promise((resolve) => {
      let replied = false;
      const sendResponse = (resp) => {
        replied = true;
        resolve(resp);
      };
      for (const listener of runtimeListeners) {
        const isAsync = listener(msg, {}, sendResponse);
        if (!isAsync && !replied) resolve(undefined);
      }
    });
  }

  return {
    ctx,
    timers,
    storageLocal,
    storageSession,
    storageLocalWrites,
    tabMap,
    tabUpdates,
    sentToOffscreen,
    dispatchMessage,
    setOffscreenExists(val) {
      offscreenExists = val;
      offscreenDocs = val ? [{ contextType: "OFFSCREEN_DOCUMENT" }] : [];
    },
    getCreateDocCount: () => createDocCount,
    getCloseDocCount: () => closeDocCount,
  };
}

function createPopupEnv(options = {}) {
  const timers = createFakeTimers();
  const elements = new Map();
  const sentMessages = [];
  const tabsCreated = [];
  const gUMCalls = [];
  const storageLocal = { ...(options.initialLocal || {}) };
  let statusPayload = options.initialStatus || {
    capturing: false,
    status: "idle",
    wsConnected: false,
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
    playbackReady: false,
    playbackError: null,
    playbackInfo: null,
    ttsMuted: false,
  };

  function makeEl(id, tag = "div") {
    const listeners = new Map();
    const classes = new Set();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      value: "",
      checked: false,
      disabled: false,
      textContent: "",
      innerHTML: "",
      title: "",
      type: "",
      name: "",
      style: { display: "" },
      children: [],
      options: [],
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
        toggle(c, force) {
          if (force === undefined) {
            if (classes.has(c)) { classes.delete(c); return false; }
            classes.add(c); return true;
          }
          if (force) classes.add(c); else classes.delete(c);
          return !!force;
        },
      },
      className: "",
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, evt = {}) {
        const list = listeners.get(type) || [];
        for (const fn of list) fn({ target: this, type, ...evt });
      },
      appendChild(child) {
        this.children.push(child);
        if (child.tagName === "OPTION") {
          this.options.push(child);
          if (this.options.length === 1 && this.value === "") this.value = child.value;
        }
        return child;
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
    Object.defineProperty(el, "innerHTML", {
      get() { return this._innerHTML || ""; },
      set(v) {
        this._innerHTML = v;
        if (v === "") {
          this.children = [];
          this.options = [];
        }
      },
    });
    return el;
  }

  const requiredIds = [
    ["status", "div"],
    ["deviceNotice", "div"],
    ["playbackInfo", "div"],
    ["ttsStatus", "div"],
    ["tabs", "div"],
    ["port", "input"],
    ["playThrough", "input"],
    ["volumeRow", "div"],
    ["volume", "input"],
    ["volumeLabel", "span"],
    ["resetVolume", "button"],
    ["outputModeRow", "div"],
    ["outputMode", "select"],
    ["sinkRow", "div"],
    ["sinkId", "select"],
    ["refreshDevices", "button"],
    ["start", "button"],
    ["stop", "button"],
  ];
  for (const [id, tag] of requiredIds) {
    elements.set(id, makeEl(id, tag));
  }
  elements.get("port").value = "8799";
  elements.get("playThrough").checked = true;
  elements.get("volume").value = "90";
  elements.get("outputMode").value = "webaudio";
  elements.get("sinkId").value = "";

  const chromeObj = {
    runtime: {
      getURL: (p) => `chrome-extension://test/${p}`,
      async sendMessage(msg) {
        sentMessages.push(JSON.parse(JSON.stringify(msg)));
        if (msg.action === "status") {
          if (options.onStatus) return await options.onStatus(msg);
          return JSON.parse(JSON.stringify(statusPayload));
        }
        if (msg.action === "updateSettings") {
          const patch = msg.patch || {};
          if (msg.persist !== false) Object.assign(storageLocal, patch);
          statusPayload = { ...statusPayload, ...patch };
          return { ok: true, state: JSON.parse(JSON.stringify(statusPayload)) };
        }
        if (msg.action === "start") {
          if (options.onStart) return await options.onStart(msg);
          return { ok: true };
        }
        if (msg.action === "stop") {
          if (options.onStop) return await options.onStop(msg);
          statusPayload = { ...statusPayload, capturing: false, status: "idle", wsConnected: false };
          return { ok: true };
        }
        return { ok: true };
      },
    },
    storage: {
      local: {
        async get(defaults) {
          const out = {};
          for (const [k, v] of Object.entries(defaults || {})) {
            out[k] = Object.prototype.hasOwnProperty.call(storageLocal, k) ? storageLocal[k] : v;
          }
          return out;
        },
        async set(obj) {
          Object.assign(storageLocal, obj);
        },
      },
    },
    tabs: {
      async query() {
        return options.tabs || [{ id: 42, title: "Video Tab", url: "https://example.com/v", audible: true, active: true }];
      },
      async create(opts) {
        tabsCreated.push(opts);
        return { id: 99, ...opts };
      },
    },
  };

  const navigatorObj = {
    mediaDevices: {
      async enumerateDevices() {
        if (options.enumeratePromise) return await options.enumeratePromise;
        if (options.enumerateThrows) throw new Error("Enumeration denied");
        return options.devices || [
          { kind: "audiooutput", deviceId: "default", label: "" },
        ];
      },
      async getUserMedia(constraints) {
        gUMCalls.push(constraints);
        throw new Error("popup must not call getUserMedia");
      },
    },
  };

  const windowTarget = createFakeEventTarget();
  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    window: {
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
      dispatchEvent: windowTarget.dispatchEvent.bind(windowTarget),
    },
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => makeEl("", tag),
    },
    navigator: navigatorObj,
    chrome: chromeObj,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Set,
    Map,
    JSON,
    Error,
    Promise,
    Math,
    Date: createFakeDate(timers),
    queueMicrotask,
  };
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(readExt("popup.js"), ctx, { filename: "popup.js" });

  return {
    elements,
    timers,
    sentMessages,
    tabsCreated,
    gUMCalls,
    storageLocal,
    setStatusPayload(next) {
      statusPayload = { ...statusPayload, ...next };
    },
  };
}

function createPermissionsEnv(options = {}) {
  const elements = new Map();
  const createdTracks = [];
  let gUMCalls = 0;
  let windowClosed = false;

  function makeEl(id, tag = "div") {
    const listeners = new Map();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      disabled: false,
      textContent: "",
      className: "",
      style: { display: "" },
      children: [],
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, evt = {}) {
        const list = listeners.get(type) || [];
        for (const fn of list) fn({ target: this, type, ...evt });
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
    };
    Object.defineProperty(el, "innerHTML", {
      get() { return this._innerHTML || ""; },
      set(v) {
        this._innerHTML = v;
        if (v === "") this.children = [];
      },
    });
    return el;
  }

  for (const [id, tag] of [
    ["grantBtn", "button"],
    ["closeBtn", "button"],
    ["result", "div"],
    ["deviceList", "ul"],
  ]) {
    elements.set(id, makeEl(id, tag));
  }

  const mediaDevices = options.noMediaDevices
    ? undefined
    : {
        async getUserMedia(constraints) {
          gUMCalls++;
          if (options.onGetUserMedia) {
            return await options.onGetUserMedia(constraints);
          }
          const track = {
            kind: "audio",
            stopped: false,
            stop() {
              this.stopped = true;
            },
          };
          createdTracks.push(track);
          return {
            getTracks: () => [track],
          };
        },
        async enumerateDevices() {
          if (options.onEnumerateDevices) {
            return await options.onEnumerateDevices();
          }
          return (
            options.devices || [
              { kind: "audiooutput", deviceId: "default", label: "Default" },
              { kind: "audiooutput", deviceId: "phones", label: "USB Headphones" },
              { kind: "audiooutput", deviceId: "speakers", label: "Desk Speakers" },
            ]
          );
        },
      };

  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => makeEl("", tag),
    },
    window: {
      close() {
        windowClosed = true;
      },
    },
    navigator: {
      mediaDevices,
    },
    String,
    Boolean,
    Number,
    Array,
    Object,
    Error,
    Promise,
    queueMicrotask,
  };
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(readExt("permissions.js"), ctx, { filename: "permissions.js" });

  return {
    elements,
    createdTracks,
    getGUMCalls: () => gUMCalls,
    wasWindowClosed: () => windowClosed,
  };
}

// ── Test runner ──
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// ── Static / Manifest / File layout ──
test("Manifest v1.1.0 keeps minimal permissions and MV3 structure", () => {
  const manifest = JSON.parse(readExt("manifest.json"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, "1.1.0");
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ["activeTab", "offscreen", "storage", "tabCapture", "tabs"]
  );
  assert.equal(manifest.background.service_worker, "background.js");
  assert.equal(manifest.action.default_popup, "popup.html");
});

test("M2/L3 static checks: permissions page exists, popup avoids getUserMedia, offscreen drops ConstantSource", () => {
  assert.equal(extExists("permissions.html"), true, "permissions.html must exist");
  assert.equal(extExists("permissions.js"), true, "permissions.js must exist");
  const popupJs = readExt("popup.js");
  assert.equal(
    /getUserMedia\s*\(/.test(popupJs),
    false,
    "popup.js must not call getUserMedia directly"
  );
  assert.match(popupJs, /permissions\.html/, "popup.js should open permissions.html");

  const permissionsJs = readExt("permissions.js");
  assert.match(permissionsJs, /NotAllowedError/);
  assert.match(permissionsJs, /NotFoundError/);
  assert.match(permissionsJs, /NotReadableError/);

  const offscreenJs = readExt("offscreen.js");
  assert.equal(
    /createConstantSource/.test(offscreenJs),
    false,
    "offscreen.js must not create a silent ConstantSourceNode keep-alive"
  );
});

test("M3/UI copy: popup.html defaults to webaudio and has accurate labels", () => {
  const html = readExt("popup.html");
  const webaudioIdx = html.indexOf('value="webaudio"');
  const mediaIdx = html.indexOf('value="media"');
  assert.ok(webaudioIdx !== -1 && mediaIdx !== -1, "both output mode options must exist");
  assert.ok(webaudioIdx < mediaIdx, "webaudio should be the default/first option");
  assert.match(html, /兼容模式/);
  assert.match(html, /2x/);
  assert.match(html, /id="deviceNotice"/);
});

// ── 16kHz ASR capture_worklet.js ──
test("capture_worklet.js mixes multi-channel to mono Float32 and posts 1024-sample (4096B) frames", () => {
  let ProcessorClass = null;
  const ctx = vm.createContext({
    AudioWorkletProcessor: class {
      constructor() {
        this.posted = [];
        this.port = {
          postMessage: (buf, transfer) => this.posted.push({ buf, transfer }),
        };
      }
    },
    registerProcessor: (name, cls) => {
      if (name === "capture-processor") ProcessorClass = cls;
    },
    Float32Array,
    Math,
  });
  vm.runInContext(readExt("capture_worklet.js"), ctx, { filename: "capture_worklet.js" });
  assert.ok(ProcessorClass, "capture-processor must be registered");

  const proc = new ProcessorClass();
  // Feed 9 blocks of 128 stereo frames = 1152 samples -> 1 full 1024-sample frame emitted
  for (let b = 0; b < 9; b++) {
    const l = new Float32Array(128).fill(0.25);
    const r = new Float32Array(128).fill(0.75);
    const keepAlive = proc.process([[l, r]]);
    assert.equal(keepAlive, true);
  }
  assert.equal(proc.posted.length, 1);
  assert.equal(proc.posted[0].buf.byteLength, 1024 * 4);
  assert.equal(proc.posted[0].transfer.length, 1);
  assert.equal(proc.posted[0].transfer[0], proc.posted[0].buf);
  const out = new Float32Array(proc.posted[0].buf);
  assert.equal(out.length, 1024);
  assert.ok(Math.abs(out[0] - 0.5) < 1e-6);

  // Silence/empty input keeps processor alive
  assert.equal(proc.process([[]]), true);
});

// ── M1: Soft-clipper curve & true bypass graph ──
test("M1: soft-clip curve math (65537 pts, exact 0 midpoint, odd symmetry, linear <= 0.9, monotonic, < 0.995)", () => {
  const env = createOffscreenEnv();
  const curve = vm.runInContext("createSoftClipCurve()", env.ctx);
  assert.equal(curve.length, 65537);
  const mid = 32768;
  assert.equal(curve[mid], 0);
  assert.ok(curve[0] > -0.995 && curve[0] < -0.99);
  assert.ok(curve[65536] < 0.995 && curve[65536] > 0.99);

  for (let i = 0; i < mid; i += 97) {
    assert.ok(
      Math.abs(curve[i] + curve[65536 - i]) < 1e-6,
      `odd symmetry broken at index ${i}`
    );
    assert.ok(curve[i] <= curve[i + 1], `curve not monotonic at index ${i}`);
  }
  for (let i = mid; i < 65536; i += 101) {
    const u = (i / 65536) * 2 - 1;
    const x = u * 1.5;
    if (x <= 0.9) {
      assert.ok(Math.abs(curve[i] - x) < 1e-6, `linear region distorted at x=${x}`);
    }
  }
  // At 150% full-scale sine wave peak, output must remain strictly < 0.995
  const peakIdx = 65536;
  assert.ok(Math.abs(curve[peakIdx]) < 0.995);
});

test("M1: true bypass at volume <= 1.0 and 2x oversampled soft-clipper crossfade at volume > 1.0", async () => {
  const env = createOffscreenEnv();
  const ack = await env.dispatchMessage({
    action: "startStream",
    streamId: "s1",
    tabId: 1,
    captureId: "c-m1",
    title: "T",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 1.0,
    outputMode: "webaudio",
    sinkId: "",
  });
  assert.equal(ack.ok, true);
  await flushMicrotasks(30);

  const playCtx = env.getPlayCtx();
  assert.ok(playCtx);
  const shaper = playCtx.nodes.find((n) => n.kind === "WaveShaperNode");
  assert.ok(shaper, "WaveShaperNode must exist in playback graph");
  assert.equal(shaper.curve.length, 65537);
  assert.equal(shaper.oversample, "2x", "soft clipper must use 2x oversampling");

  // Locate direct bypass branch and limiter wet branch feeding the output bus gain
  const gainNodes = playCtx.nodes.filter((n) => n.kind === "GainNode");
  const shaperInputPreGain = gainNodes.find((g) => g.outputs.has(shaper));
  assert.ok(shaperInputPreGain, "softClipPreGain must feed WaveShaperNode");
  assert.ok(Math.abs(shaperInputPreGain.gain.value - 1 / 1.5) < 1e-6);

  const wetGain = [...shaper.outputs].find((n) => n.kind === "GainNode");
  assert.ok(wetGain, "limiter wet GainNode must follow WaveShaperNode");

  const outputBusGain = [...wetGain.outputs].find((n) => n.kind === "GainNode");
  assert.ok(outputBusGain, "outputBusGain must sum wet and direct branches");

  const directGain = gainNodes.find((g) => g !== wetGain && g.outputs.has(outputBusGain));
  assert.ok(directGain, "directGain bypass branch must connect directly to outputBusGain");

  // At volume = 1.0: exact bypass (direct=1, wet=0), boostActive=false
  assert.equal(directGain.gain.getLastTarget(), 1);
  assert.equal(wetGain.gain.getLastTarget(), 0);
  let st = env.getMergedState("c-m1");
  assert.equal(st.playbackInfo.boostActive, false);

  // Move audio clock forward and raise volume to 1.35 -> crossfade engages limiter
  env.setAudioTime(1.0);
  await env.dispatchMessage({ action: "setVolume", captureId: "c-m1", volume: 1.35 });
  await flushMicrotasks();
  assert.equal(directGain.gain.getLastTarget(), 0);
  assert.equal(wetGain.gain.getLastTarget(), 1);
  const crossfadeOp = wetGain.gain.events.at(-1);
  assert.ok(
    crossfadeOp.op === "setTargetAtTime" || crossfadeOp.op === "linearRampToValueAtTime",
    "crossing 100% must smoothly crossfade instead of instant step"
  );
  st = env.getMergedState("c-m1");
  assert.equal(st.playbackInfo.boostActive, true);

  // Back to 0.8 -> pure bypass again
  env.setAudioTime(2.0);
  await env.dispatchMessage({ action: "setVolume", captureId: "c-m1", volume: 0.8 });
  await flushMicrotasks();
  assert.equal(directGain.gain.getLastTarget(), 1);
  assert.equal(wetGain.gain.getLastTarget(), 0);
  st = env.getMergedState("c-m1");
  assert.equal(st.playbackInfo.boostActive, false);
});

// ── M3: Default outputMode, latencyHint, sinkId at ctor, channel count update ──
test("M3: defaults to webaudio + balanced latencyHint, passes sinkId to ctor, updates channelCount on devicechange", async () => {
  const ctorConfigs = [];
  const env = createOffscreenEnv({
    initialMaxChannelCount: 2,
    onCtxPlayCtor: (cfg) => ctorConfigs.push(cfg),
  });
  const ack = await env.dispatchMessage({
    action: "startStream",
    streamId: "s1",
    tabId: 1,
    captureId: "c-m3",
    title: "T",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    sinkId: "phones",
  });
  assert.equal(ack.ok, true);
  await flushMicrotasks(30);

  assert.equal(ctorConfigs.length, 1);
  assert.equal(ctorConfigs[0].latencyHint, "balanced");
  assert.equal(ctorConfigs[0].sinkId, "phones");

  const st1 = env.getMergedState("c-m3");
  const info = st1.playbackInfo;
  assert.equal(info.outputMode, "webaudio");
  assert.equal(info.requestedOutputMode, "webaudio");
  assert.equal(info.requestedSinkId, "phones");
  assert.equal(info.effectiveSinkId, "phones");
  assert.equal(info.latencyHint, "balanced");
  assert.equal(info.sinkSupported, true);
  assert.equal(info.sinkFallback, false);
  assert.equal(info.maxChannelCount, 2);
  assert.equal(info.channelCount, 2);
  assert.equal(typeof info.sampleRate, "number");
  assert.equal(st1.playbackReady, true);
  assert.equal(st1.playbackError, null);

  // Device changes to 6-channel output
  const playCtx = env.getPlayCtx();
  playCtx.destination.maxChannelCount = 6;
  env.capturedStreams[0]._track.getSettings = () => ({ channelCount: 6, sampleRate: 48000 });
  env.triggerDeviceChange();
  await flushMicrotasks(40);

  const st2 = env.getMergedState("c-m3");
  assert.equal(st2.playbackInfo.maxChannelCount, 6);
  assert.equal(st2.playbackInfo.channelCount, 6);
});

// ── H1: Hanging playback never blocks 16kHz ASR WebSocket or PCM streaming ──
for (const hangCase of [
  { name: "play()", opts: () => ({ onAudioElPlay: () => createDeferred().promise }), outputMode: "media" },
  { name: "resume()", opts: () => ({ onCtxPlayResume: () => createDeferred().promise }), outputMode: "webaudio" },
  { name: "setSinkId()", opts: () => ({ onCtxPlaySetSinkId: () => createDeferred().promise }), outputMode: "webaudio" },
]) {
  test(`H1: hanging ${hangCase.name} does NOT block 16kHz WS or PCM streaming; times out cleanly`, async () => {
    const env = createOffscreenEnv(hangCase.opts());
    const ack = await env.dispatchMessage({
      action: "startStream",
      streamId: "s-h1",
      tabId: 1,
      captureId: "c-h1",
      title: "Hang Test",
      url: "https://example.com",
      port: 8799,
      playThrough: true,
      volume: 0.9,
      outputMode: hangCase.outputMode,
      sinkId: hangCase.name === "setSinkId()" ? "phones" : "",
    });
    assert.equal(ack.ok, true, "startStream ack must not hang");
    await flushMicrotasks(30);

    // WS MUST already be connected and forwarding PCM frames while playback is stuck
    assert.equal(env.wsInstances.length, 1, "WebSocket must be created before playback finishes");
    const ws = env.wsInstances[0];
    assert.equal(ws.readyState, 1, "WebSocket must reach OPEN");
    const pcm = new Float32Array(1024).fill(0.1).buffer;
    env.workletNodes[0].port.onmessage({ data: pcm });
    const binarySent = ws.sent.filter((d) => d instanceof ArrayBuffer);
    assert.equal(binarySent.length, 1, "16kHz PCM frame must stream immediately");

    // Advance past the 5s playback timeout
    await env.timers.advance(5200);
    const st = env.getMergedState("c-h1");
    if (hangCase.name === "play()") {
      // Falling back to webaudio on media play() timeout is acceptable as long as playbackError explains it.
      assert.ok(st.playbackError, "playbackError must be set after play() timeout");
    } else {
      assert.equal(st.playbackReady, false, `${hangCase.name} timeout must leave playbackReady=false`);
      assert.ok(st.playbackError, "playbackError must be set after timeout");
    }
    assert.equal(st.wsConnected, true, "WS must stay connected after playback timeout");
  });
}

// ── H2: Rapid switching, AbortError, stale captureId ──
test("H2: rapid media -> webaudio -> media never leaves dual outputs connected", async () => {
  const play1 = createDeferred();
  const sinkMid = createDeferred();
  const play2 = createDeferred();
  let playAttempt = 0;

  const env = createOffscreenEnv({
    onAudioElPlay: () => {
      playAttempt++;
      return playAttempt === 1 ? play1.promise : play2.promise;
    },
    onCtxPlaySetSinkId: (sink) => {
      if (sink === "phones") return sinkMid.promise;
      return Promise.resolve();
    },
  });

  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-h2",
    tabId: 1,
    captureId: "c-h2",
    title: "Race",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "media",
    sinkId: "",
  });
  await flushMicrotasks(20);

  // Rapidly queue webaudio (with hanging setSinkId) then back to media
  const pMode1 = env.dispatchMessage({ action: "setOutputMode", captureId: "c-h2", outputMode: "webaudio" });
  const pSink = env.dispatchMessage({ action: "setSinkId", captureId: "c-h2", sinkId: "phones" });
  const pMode2 = env.dispatchMessage({ action: "setOutputMode", captureId: "c-h2", outputMode: "media" });
  await flushMicrotasks(20);

  // Now resolve in hostile order: first play rejects AbortError, second succeeds, old sink finishes last
  play1.reject(makeAbortError());
  play2.resolve();
  sinkMid.resolve();
  await Promise.all([pMode1, pSink, pMode2]);
  await flushMicrotasks(40);

  const outputs = env.getActiveOutputs();
  assert.ok(outputs.length <= 1, `expected at most 1 active output, got ${JSON.stringify(outputs)}`);
  assert.deepEqual(outputs, ["media"], "final requested mode media must be the sole active output");
  const st = env.getMergedState("c-h2");
  assert.equal(st.playbackInfo.outputMode, "media");
  assert.equal(st.playbackInfo.requestedOutputMode, "media");
});

test("H2: intentional AbortError from superseded play() does NOT trigger fallback to webaudio", async () => {
  const firstPlay = createDeferred();
  const secondPlay = createDeferred();
  let attempt = 0;

  const env = createOffscreenEnv({
    onAudioElPlay: () => {
      attempt++;
      return attempt === 1 ? firstPlay.promise : secondPlay.promise;
    },
  });

  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-abort",
    tabId: 1,
    captureId: "c-abort",
    title: "Abort",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "media",
    sinkId: "",
  });
  await flushMicrotasks(20);

  // Trigger a sink switch (restarting media playback) so attempt 1 gets aborted
  const switchP = env.dispatchMessage({ action: "setSinkId", captureId: "c-abort", sinkId: "phones" });
  await flushMicrotasks(20);
  firstPlay.reject(makeAbortError("interrupted by new load"));
  secondPlay.resolve();
  await switchP;
  await flushMicrotasks(30);

  const outputs = env.getActiveOutputs();
  assert.deepEqual(outputs, ["media"], "AbortError must not force fallback to webaudio");
});

test("H2: stale async resolutions after stop/restart never corrupt newer captureId state", async () => {
  const oldPlay = createDeferred();
  let call = 0;
  const env = createOffscreenEnv({
    onAudioElPlay: () => {
      call++;
      return call === 1 ? oldPlay.promise : Promise.resolve();
    },
  });

  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-old",
    tabId: 1,
    captureId: "cap-old",
    title: "Old",
    url: "https://old.example",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "media",
    sinkId: "",
  });
  await flushMicrotasks(20);

  // Restart with a brand new captureId
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-new",
    tabId: 2,
    captureId: "cap-new",
    title: "New",
    url: "https://new.example",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(30);

  const msgCountBefore = env.messages.length;
  // Stale promise rejects now
  oldPlay.reject(new Error("old device crashed"));
  await flushMicrotasks(40);

  const newMsgs = env.messages.slice(msgCountBefore).filter((m) => m.captureId === "cap-new");
  assert.equal(newMsgs.length, 0, "stale task must never report under newer captureId");
  assert.deepEqual(env.getActiveOutputs(), ["webaudio"], "newer session output must remain intact");

  // Capture-scoped command with stale captureId must be rejected and leave playGain intact.
  const staleVolAck = await env.dispatchMessage({ action: "setVolume", captureId: "cap-old", volume: 0.1 });
  assert.equal(staleVolAck.ok, false);
  const ping = await env.dispatchMessage({ action: "pingOffscreen", captureId: "cap-new" });
  assert.equal(ping.alive, true);
  // H-D: volume is owned by background, not echoed in internalStatus; check actual gain node.
  assert.equal(env.getMergedState("cap-new").volume, undefined);
  const newPlayCtx = env.getPlayCtx();
  const newSrc = newPlayCtx.nodes.find((n) => n.kind === "MediaStreamAudioSourceNode");
  const newGain = [...newSrc.outputs].find((n) => n.kind === "GainNode");
  assert.equal(newGain.gain.getLastTarget(), 0.9);
});

// ── H3: Unplugged sink detection, truthful sinkFallback, listeners ──
test("H3: unplugged requestedSinkId is detected via enumerateDevices even when setSinkId(sameId) is a no-op", async () => {
  const env = createOffscreenEnv();
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-h3",
    tabId: 1,
    captureId: "c-h3",
    title: "Hotplug",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "phones",
  });
  await flushMicrotasks(30);

  const playCtx = env.getPlayCtx();
  assert.ok(playCtx._listenerCount("error") >= 1, "ctxPlay must listen to error");
  assert.ok(playCtx._listenerCount("statechange") >= 1, "ctxPlay must listen to statechange");
  assert.ok(playCtx._listenerCount("sinkchange") >= 1, "ctxPlay must listen to sinkchange");

  // Unplug "phones" — note FakeAudioContext.setSinkId("phones") would resolve no-op!
  env.setDevices([{ kind: "audiooutput", deviceId: "default", label: "Default" }]);
  env.triggerDeviceChange();
  await flushMicrotasks(40);

  const st = env.getMergedState("c-h3");
  assert.equal(st.playbackInfo.requestedSinkId, "phones");
  assert.equal(st.playbackInfo.effectiveSinkId, "");
  assert.equal(st.playbackInfo.sinkFallback, true, "sinkFallback must be true when fallback to '' succeeds");
  assert.equal(playCtx.sinkId, "");
});

test("H3: sinkFallback is false and playbackError is set when fallback to '' also fails", async () => {
  const env = createOffscreenEnv({
    setSinkIdRejectsFor: () => true,
  });
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-h3b",
    tabId: 1,
    captureId: "c-h3b",
    title: "Fallback Fail",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "phones",
  });
  await flushMicrotasks(30);

  const st = env.getMergedState("c-h3b");
  assert.equal(st.playbackInfo.sinkFallback, false, "sinkFallback must be false when fallback fails");
  assert.ok(st.playbackError, "playbackError must be reported when fallback fails");
});

test("H3: sinkSupported is false when setSinkId API is unavailable", async () => {
  const env = createOffscreenEnv({ audioCtxSupportsSetSinkId: false });
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-h3c",
    tabId: 1,
    captureId: "c-h3c",
    title: "No setSinkId",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "phones",
  });
  await flushMicrotasks(30);

  const st = env.getMergedState("c-h3c");
  assert.equal(st.playbackInfo.sinkSupported, false);
});

// ── M4: Gain ramping, TTS mute fade-out/in, no reschedule while muted, teardown stays muted ──
test("M4: cancelAndHoldAtTime (with cancelScheduledValues fallback), TTS fade-out/in, no ramp on setVolume while muted, teardown stays muted", async () => {
  const env = createOffscreenEnv({ supportsCancelAndHold: true });
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-m4",
    tabId: 1,
    captureId: "c-m4",
    title: "Gain",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(30);

  const playCtx = env.getPlayCtx();
  const src = playCtx.nodes.find((n) => n.kind === "MediaStreamAudioSourceNode");
  const playGain = [...src.outputs].find((n) => n.kind === "GainNode");
  assert.ok(playGain, "playGain must immediately follow sourcePlayNode");

  // Volume change uses cancelAndHoldAtTime + ~15ms setTargetAtTime
  env.setAudioTime(0.5);
  await env.dispatchMessage({ action: "setVolume", captureId: "c-m4", volume: 1.2 });
  assert.ok(playGain.gain.events.some((e) => e.op === "cancelAndHoldAtTime"));
  const targetEvt = playGain.gain.events.at(-1);
  assert.equal(targetEvt.op, "setTargetAtTime");
  assert.ok(Math.abs(targetEvt.value - 1.2) < 1e-6);
  assert.ok(Math.abs(targetEvt.tc - 0.015) < 1e-4);

  // TTS mute uses short fade-out (<= 10ms linearRampToValueAtTime to 0)
  const ws = env.wsInstances[0];
  env.setAudioTime(1.0);
  ws._emitMessage({ type: "set_tts_mute", muted: true });
  await flushMicrotasks(15);
  const muteRamp = playGain.gain.events.at(-1);
  assert.equal(muteRamp.op, "linearRampToValueAtTime");
  assert.equal(muteRamp.value, 0);
  assert.ok(muteRamp.time > 1.0 && muteRamp.time - 1.0 <= 0.01, "fade-out should be ~4ms (<= 10ms)");

  // Background notified with ttsMute
  assert.ok(env.messages.some((m) => m.action === "ttsMute" && m.captureId === "c-m4" && m.muted === true));

  // Changing volume while ttsMuted must NOT reschedule gain events
  const eventCountWhileMuted = playGain.gain.events.length;
  await env.dispatchMessage({ action: "setVolume", captureId: "c-m4", volume: 1.42 });
  assert.equal(playGain.gain.events.length, eventCountWhileMuted, "setVolume while ttsMuted must not reschedule gain ramps");

  // 16kHz PCM keeps flowing while muted
  const pcm = new Float32Array(1024).fill(0.2).buffer;
  env.workletNodes[0].port.onmessage({ data: pcm });
  assert.equal(ws.sent.filter((d) => d instanceof ArrayBuffer).length, 1);

  // Unmute uses short fade-in (~8ms) to updated volume 1.42
  env.setAudioTime(2.0);
  ws._emitMessage({ type: "set_tts_mute", muted: false });
  await flushMicrotasks(15);
  const unmuteRamp = playGain.gain.events.at(-1);
  assert.equal(unmuteRamp.op, "linearRampToValueAtTime");
  assert.ok(Math.abs(unmuteRamp.value - 1.42) < 1e-6);
  assert.ok(unmuteRamp.time > 2.0 && unmuteRamp.time - 2.0 <= 0.02, "fade-in should be ~8ms (<= 20ms)");

  // Mute again, then stopStream — teardown MUST NOT unmute physical gain before disconnecting
  env.setAudioTime(3.0);
  ws._emitMessage({ type: "set_tts_mute", muted: true });
  await flushMicrotasks(15);
  const beforeTeardownCount = playGain.gain.events.length;
  await env.dispatchMessage({ action: "stopStream", captureId: "c-m4" });
  const afterTeardownEvents = playGain.gain.events.slice(beforeTeardownCount);
  assert.equal(
    afterTeardownEvents.some((e) => e.value > 0),
    false,
    "teardown must not unmute physical gain before disconnecting"
  );

  // Verify fallback when cancelAndHoldAtTime is missing
  const envFallback = createOffscreenEnv({ supportsCancelAndHold: false });
  await envFallback.dispatchMessage({
    action: "startStream",
    streamId: "s-m4fb",
    tabId: 1,
    captureId: "c-m4fb",
    title: "Fallback",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(20);
  await envFallback.dispatchMessage({ action: "setVolume", captureId: "c-m4fb", volume: 0.5 });
  const fbSrc = envFallback.getPlayCtx().nodes.find((n) => n.kind === "MediaStreamAudioSourceNode");
  const fbGain = [...fbSrc.outputs].find((n) => n.kind === "GainNode");
  assert.ok(fbGain.gain.events.some((e) => e.op === "cancelScheduledValues"));
});

// ── L1 runtime, L3, M6 offscreen ──
test("L1 runtime + L3 + M6 offscreen: live setPlayThrough toggles playback only, stops tracks, no ConstantSource, pingOffscreen works", async () => {
  const env = createOffscreenEnv();
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-l1",
    tabId: 1,
    captureId: "c-l1",
    title: "Live PT",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "media",
    sinkId: "",
  });
  await flushMicrotasks(30);

  assert.equal(env.constantSources.length, 0, "no ConstantSourceNode allowed");
  assert.equal(env.wsInstances.length, 1);
  const ws = env.wsInstances[0];
  assert.deepEqual(env.getActiveOutputs(), ["media"]);

  const ping1 = await env.dispatchMessage({ action: "pingOffscreen", captureId: "c-l1" });
  assert.equal(ping1.ok, true);
  assert.equal(ping1.alive, true);
  assert.equal(ping1.state.wsConnected, true);

  // Disable playThrough live — ASR WS must stay untouched
  const ackOff = await env.dispatchMessage({ action: "setPlayThrough", captureId: "c-l1", playThrough: false });
  assert.equal(ackOff.ok, true);
  await flushMicrotasks(30);
  assert.equal(env.wsInstances.length, 1);
  assert.equal(ws.closed, false);
  assert.deepEqual(env.getActiveOutputs(), []);

  // Re-enable playThrough live
  const ackOn = await env.dispatchMessage({ action: "setPlayThrough", captureId: "c-l1", playThrough: true });
  assert.equal(ackOn.ok, true);
  await flushMicrotasks(30);
  assert.equal(env.wsInstances.length, 1);
  assert.deepEqual(env.getActiveOutputs(), ["media"]);

  // Stop stream — generated mediaDest tracks must be stopped, pingOffscreen alive=false
  await env.dispatchMessage({ action: "stopStream", captureId: "c-l1" });
  await flushMicrotasks(20);
  for (const dest of env.mediaDestNodes) {
    for (const tr of dest._tracks) {
      assert.equal(tr.stopped, true, "media destination track must be stopped on teardown");
    }
  }
  const ping2 = await env.dispatchMessage({ action: "pingOffscreen", captureId: "c-l1" });
  assert.equal(ping2.ok, true);
  assert.equal(ping2.alive, false);
});

// ── Background tests: M5, M6, L1 tab mute, L4 persist:false ──
test("M5: updateSettings during async startCapture() is never overwritten by stale snapshot", async () => {
  const gStreamDeferred = createDeferred();
  const env = createBackgroundEnv({
    initialLocal: { volume: 0.9, outputMode: "webaudio", sinkId: "", playThrough: true, port: 8799 },
    onGetMediaStreamId: () => gStreamDeferred.promise,
  });

  const startPromise = env.dispatchMessage({
    action: "start",
    tabId: 1,
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(15);

  // User changes settings while startCapture() is waiting on getMediaStreamId
  const upd = await env.dispatchMessage({
    action: "updateSettings",
    patch: { volume: 1.45, sinkId: "dac-b", outputMode: "media" },
  });
  assert.equal(upd.ok, true);

  gStreamDeferred.resolve("stream-m5");
  const startResp = await startPromise;
  assert.equal(startResp.ok, true);

  assert.equal(env.storageLocal.volume, 1.45);
  assert.equal(env.storageLocal.sinkId, "dac-b");
  assert.equal(env.storageLocal.outputMode, "media");

  const startStreamMsg = env.sentToOffscreen.find((m) => m.action === "startStream");
  assert.ok(startStreamMsg);
  assert.equal(startStreamMsg.volume, 1.45);
  assert.equal(startStreamMsg.sinkId, "dac-b");
  assert.equal(startStreamMsg.outputMode, "media");
});

test("M6 background: wake-up detects missing/dead offscreen via getContexts/pingOffscreen and restores tab mute", async () => {
  // Case A: getContexts returns []
  const envA = createBackgroundEnv({
    initialOffscreenExists: false,
    initialSession: {
      captureState: {
        capturing: true,
        tabId: 1,
        status: "streaming",
        wsConnected: true,
        prevMuted: false,
        mutedByUs: true,
        captureId: "dead-cap-a",
      },
    },
    tabs: [{ id: 1, title: "T", url: "https://example.com", mutedInfo: { muted: true, extensionId: "ext-livetranslate-test" } }],
  });
  const stA = await envA.dispatchMessage({ action: "status" });
  assert.equal(stA.capturing, false);
  assert.equal(envA.tabMap.get(1).mutedInfo.muted, false, "tab mute must be restored when offscreen is missing");

  // Case B: getContexts returns doc, but pingOffscreen reports alive: false
  const envB = createBackgroundEnv({
    initialOffscreenExists: true,
    initialSession: {
      captureState: {
        capturing: true,
        tabId: 1,
        status: "streaming",
        wsConnected: true,
        prevMuted: false,
        mutedByUs: true,
        captureId: "dead-cap-b",
      },
    },
    tabs: [{ id: 1, title: "T", url: "https://example.com", mutedInfo: { muted: true, extensionId: "ext-livetranslate-test" } }],
    onOffscreenMessage: async (msg) => {
      if (msg.action === "pingOffscreen") return { ok: true, alive: false, state: {} };
      return { ok: true };
    },
  });
  const stB = await envB.dispatchMessage({ action: "status" });
  assert.equal(stB.capturing, false);
  assert.equal(envB.tabMap.get(1).mutedInfo.muted, false, "tab mute must be restored when pingOffscreen reports dead");

  // Case C: getContexts returns doc and pingOffscreen reports alive: true
  const envC = createBackgroundEnv({
    initialOffscreenExists: true,
    initialSession: {
      captureState: {
        capturing: true,
        tabId: 1,
        status: "streaming",
        wsConnected: false,
        prevMuted: false,
        mutedByUs: true,
        captureId: "live-cap-c",
      },
    },
    tabs: [{ id: 1, title: "T", url: "https://example.com", mutedInfo: { muted: true, extensionId: "ext-livetranslate-test" } }],
    onOffscreenMessage: async (msg) => {
      if (msg.action === "pingOffscreen") {
        return { ok: true, alive: true, state: { status: "streaming", wsConnected: true, playbackReady: true, playbackError: null, playbackInfo: null, ttsMuted: false } };
      }
      return { ok: true };
    },
  });
  const stC = await envC.dispatchMessage({ action: "status" });
  assert.equal(stC.capturing, true);
  assert.equal(stC.wsConnected, true);
});

test("M6 background: internalStatus ignores non-whitelisted fields and startStream ack error is checked", async () => {
  const env = createBackgroundEnv();
  const startResp = await env.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: true });
  assert.equal(startResp.ok, true);
  const st0 = await env.dispatchMessage({ action: "status" });
  const origCapId = st0.captureId;
  assert.ok(origCapId);

  await env.dispatchMessage({
    action: "internalStatus",
    captureId: origCapId,
    state: {
      wsConnected: true,
      captureId: "HIJACKED",
      mutedByUs: false,
      prevMuted: true,
      capturing: false,
      tabId: 999,
      settingsVersion: 9999,
    },
  });
  const st1 = await env.dispatchMessage({ action: "status" });
  assert.equal(st1.wsConnected, true);
  assert.equal(st1.captureId, origCapId);
  assert.equal(st1.capturing, true);
  assert.equal(st1.tabId, 1);
  assert.equal(st1.mutedByUs, true);
  assert.equal(st1.prevMuted, false);

  // startStream ack returns { ok: false }
  const envFail = createBackgroundEnv({
    onOffscreenMessage: async (msg) => {
      if (msg.action === "startStream") return { ok: false, error: "capture init failed" };
      return { ok: true };
    },
  });
  const failResp = await envFail.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: true });
  assert.equal(failResp.ok, false);
  assert.match(failResp.error, /capture init failed/);
  assert.equal(envFail.tabMap.get(1).mutedInfo.muted, false);
});

test("L1/L4 background: live playThrough updates tab mute & forwards setPlayThrough; persist:false skips storage.local", async () => {
  const env = createBackgroundEnv();
  await env.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: true });
  assert.equal(env.tabMap.get(1).mutedInfo.muted, true);

  const writesBefore = env.storageLocalWrites.length;
  await env.dispatchMessage({ action: "updateSettings", patch: { volume: 1.2 }, persist: false });
  assert.equal(env.storageLocalWrites.length, writesBefore, "persist: false must not write storage.local");
  assert.ok(env.sentToOffscreen.some((m) => m.action === "setVolume" && m.volume === 1.2));

  await env.dispatchMessage({ action: "updateSettings", patch: { playThrough: false } });
  assert.ok(env.sentToOffscreen.some((m) => m.action === "setPlayThrough" && m.playThrough === false));
  assert.equal(env.tabMap.get(1).mutedInfo.muted, false, "disabling playThrough without TTS mute should unmute tab");

  await env.dispatchMessage({ action: "updateSettings", patch: { playThrough: true } });
  assert.ok(env.sentToOffscreen.some((m) => m.action === "setPlayThrough" && m.playThrough === true));
  assert.equal(env.tabMap.get(1).mutedInfo.muted, true, "re-enabling playThrough should mute tab");
});

// ── Popup tests: M2, L1, L2, L4, M5, M3 ──
test("M2 popup: refreshDevices opens permissions.html tab and never calls getUserMedia", async () => {
  const env = createPopupEnv({
    devices: [{ kind: "audiooutput", deviceId: "default", label: "" }],
  });
  await flushMicrotasks(30);
  env.elements.get("refreshDevices").dispatch("click");
  await flushMicrotasks(30);

  assert.equal(env.gUMCalls.length, 0, "popup must never call getUserMedia");
  assert.ok(
    env.tabsCreated.some((t) => String(t.url).includes("permissions.html")),
    "popup must open permissions.html tab when labels are locked"
  );
});

test("L2 popup: preserves saved sinkId when enumerateDevices throws and does not block tab loading", async () => {
  const env = createPopupEnv({
    initialLocal: { sinkId: "my-dac-123", outputMode: "webaudio", volume: 0.9, playThrough: true, port: 8799 },
    enumerateThrows: true,
  });
  await flushMicrotasks(30);

  env.elements.get("start").dispatch("click");
  await flushMicrotasks(30);
  const startMsg = env.sentMessages.find((m) => m.action === "start");
  assert.ok(startMsg, "start message must be sent");
  assert.equal(startMsg.sinkId, "my-dac-123", "saved sinkId must be preserved when enumeration fails");

  // Non-blocking init when enumerateDevices hangs
  const envHang = createPopupEnv({
    enumeratePromise: createDeferred().promise,
  });
  await flushMicrotasks(30);
  assert.ok(envHang.elements.get("tabs").children.length > 0, "tabs must render even while enumerateDevices is pending");
});

test("L4 popup: debounces persist:false during rapid input and flushes persist:true on timer and change", async () => {
  const env = createPopupEnv();
  await flushMicrotasks(30);
  env.sentMessages.length = 0;

  const volEl = env.elements.get("volume");
  for (const v of [100, 110, 120, 130]) {
    volEl.value = String(v);
    volEl.dispatch("input");
  }
  await flushMicrotasks(15);

  const volMsgs = env.sentMessages.filter((m) => m.action === "updateSettings" && m.patch?.volume !== undefined);
  assert.equal(volMsgs.length, 4, "all live volume updates must be sent immediately");
  assert.ok(volMsgs.every((m) => m.persist === false), "rapid input must use persist: false");

  // Flush via debounce timer (150ms)
  await env.timers.advance(200);
  const persisted = env.sentMessages.filter((m) => m.action === "updateSettings" && m.persist !== false && m.patch?.volume !== undefined);
  assert.equal(persisted.length, 1);
  assert.ok(Math.abs(persisted[0].patch.volume - 1.3) < 1e-6);

  // Immediate flush on change event
  env.sentMessages.length = 0;
  volEl.value = "140";
  volEl.dispatch("change");
  await flushMicrotasks(10);
  const changeMsg = env.sentMessages.find((m) => m.action === "updateSettings" && m.persist !== false);
  assert.ok(changeMsg, "change event must flush persist: true immediately");
  assert.ok(Math.abs(changeMsg.patch.volume - 1.4) < 1e-6);
});

test("L1/M3/M5 popup: deviceNotice survives polling, playbackInfo shows processing rate & errors, starting disables controls", async () => {
  const env = createPopupEnv({
    initialStatus: {
      capturing: true,
      status: "starting",
      wsConnected: false,
      port: 8799,
      playThrough: true,
      volume: 1.25,
      outputMode: "webaudio",
      sinkId: "phones",
      playbackReady: false,
      playbackError: "sink unavailable",
      playbackInfo: {
        sampleRate: 48000,
        channelCount: 2,
        maxChannelCount: 2,
        outputMode: "webaudio",
        requestedOutputMode: "webaudio",
        requestedSinkId: "phones",
        effectiveSinkId: "",
        sinkSupported: true,
        sinkFallback: true,
        boostActive: true,
        latencyHint: "balanced",
      },
      ttsMuted: false,
    },
  });
  await flushMicrotasks(30);

  // M5: controls disabled while starting
  assert.equal(env.elements.get("volume").disabled, true);
  assert.equal(env.elements.get("outputMode").disabled, true);
  assert.equal(env.elements.get("sinkId").disabled, true);
  assert.equal(env.elements.get("playThrough").disabled, true);

  // M3: playbackInfo shows processing sample rate, fallback & error
  const infoText = env.elements.get("playbackInfo").textContent;
  assert.match(infoText, /处理\s*48kHz/);
  assert.match(infoText, /2\s*声道/);
  assert.match(infoText, /回退|默认/);
  assert.match(infoText, /sink unavailable/);

  // L1: deviceNotice is preserved across 1s status polls
  env.elements.get("refreshDevices").dispatch("click");
  await flushMicrotasks(20);
  const noticeBefore = env.elements.get("deviceNotice").textContent;
  assert.ok(noticeBefore.length > 0, "deviceNotice should be populated after clicking refreshDevices");
  await env.timers.advance(1100);
  assert.equal(env.elements.get("deviceNotice").textContent, noticeBefore, "1s poll must not erase deviceNotice");
});

// ── Round-2 Codex audit regressions ──
test("H-A background: unresponsive pingOffscreen triggers stopStream + closeDocument and keeps error if close fails", async () => {
  const envOk = createBackgroundEnv({
    initialOffscreenExists: true,
    initialSession: {
      captureState: {
        capturing: true,
        tabId: 1,
        status: "streaming",
        wsConnected: true,
        prevMuted: false,
        mutedByUs: true,
        captureId: "hung-cap-1",
      },
    },
    tabs: [{ id: 1, title: "T", url: "https://example.com", mutedInfo: { muted: true, extensionId: "ext-livetranslate-test" } }],
    onOffscreenMessage: async (msg) => {
      if (msg.action === "pingOffscreen") return { ok: false, error: "timeout" };
      return { ok: true };
    },
  });
  const pOk = envOk.dispatchMessage({ action: "status" });
  await flushMicrotasks(30);
  await envOk.timers.advance(500);
  await envOk.timers.advance(500);
  await envOk.timers.advance(500);
  const stOk = await pOk;
  assert.equal(stOk.capturing, false);
  assert.ok(envOk.sentToOffscreen.some((m) => m.action === "stopStream" && m.captureId === "hung-cap-1"));
  assert.ok(envOk.getCloseDocCount() >= 1, "must close unresponsive offscreen document");
  assert.equal(envOk.tabMap.get(1).mutedInfo.muted, false);

  const envCloseFail = createBackgroundEnv({
    initialOffscreenExists: true,
    initialSession: {
      captureState: {
        capturing: true,
        tabId: 1,
        status: "streaming",
        wsConnected: true,
        prevMuted: false,
        mutedByUs: true,
        captureId: "hung-cap-2",
      },
    },
    tabs: [{ id: 1, title: "T", url: "https://example.com", mutedInfo: { muted: true, extensionId: "ext-livetranslate-test" } }],
    onOffscreenMessage: async (msg) => {
      if (msg.action === "pingOffscreen") return { ok: false, error: "timeout" };
      return { ok: true };
    },
    onCloseDocument: async () => {
      throw new Error("closeDocument blocked");
    },
  });
  const pFail = envCloseFail.dispatchMessage({ action: "status" });
  await flushMicrotasks(30);
  await envCloseFail.timers.advance(500);
  await envCloseFail.timers.advance(500);
  await envCloseFail.timers.advance(500);
  const stFail = await pFail;
  assert.equal(stFail.capturing, true, "must not claim idle when closeDocument fails");
  assert.equal(stFail.captureId, "hung-cap-2", "must preserve captureId ownership when closeDocument fails");
  assert.ok(stFail.error, "must report recoverable error when closeDocument fails");
});

test("H-D background: stale internalStatus cannot overwrite authoritative user preferences", async () => {
  const env = createBackgroundEnv();
  await env.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: true, volume: 0.9, outputMode: "webaudio", sinkId: "" });
  const st0 = await env.dispatchMessage({ action: "status" });
  await env.dispatchMessage({ action: "updateSettings", patch: { volume: 1.45, playThrough: false, outputMode: "media", sinkId: "dac-b" } });
  await env.dispatchMessage({
    action: "internalStatus",
    captureId: st0.captureId,
    state: {
      volume: 1.1,
      playThrough: true,
      outputMode: "webaudio",
      sinkId: "",
      wsConnected: true,
    },
  });
  const st1 = await env.dispatchMessage({ action: "status" });
  assert.equal(st1.volume, 1.45);
  assert.equal(st1.playThrough, false);
  assert.equal(st1.outputMode, "media");
  assert.equal(st1.sinkId, "dac-b");
  assert.equal(st1.wsConnected, true);
});

test("H-B/M-A offscreen: single shared deadline on hanging setSinkId and late setSinkId reconciles back to latest request", async () => {
  // Single shared deadline (<= 5500ms, NOT 10000ms)
  const slowSink = createDeferred();
  let sinkCalls = 0;
  const envHang = createOffscreenEnv({
    onCtxPlaySetSinkId: () => {
      sinkCalls++;
      return slowSink.promise;
    },
  });
  await envHang.dispatchMessage({
    action: "startStream",
    streamId: "s-ma",
    tabId: 1,
    captureId: "c-ma",
    title: "T",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "phones",
  });
  await flushMicrotasks(20);
  await envHang.timers.advance(5100);
  const stHang = envHang.getMergedState("c-ma");
  assert.equal(stHang.playbackReady, false);
  assert.equal(stHang.playbackInfo.sinkFallback, false);
  assert.ok(stHang.playbackError);
  assert.equal(sinkCalls, 1, "must not start a second 5s setSinkId('') wait after primary timeout");

  // Late setSinkId("phones") finishing after switching back to "" must reconcile back to ""
  const lateSink = createDeferred();
  const envLate = createOffscreenEnv({
    onCtxPlaySetSinkId: (sink) => (sink === "phones" ? lateSink.promise : Promise.resolve()),
  });
  await envLate.dispatchMessage({
    action: "startStream",
    streamId: "s-hb",
    tabId: 1,
    captureId: "c-hb",
    title: "T",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "phones",
  });
  await flushMicrotasks(20);
  const switchDefaultP = envLate.dispatchMessage({ action: "setSinkId", captureId: "c-hb", sinkId: "" });
  await flushMicrotasks(20);
  // Resolve the earlier slow setSinkId("phones") AFTER user already requested ""
  lateSink.resolve();
  await switchDefaultP;
  await flushMicrotasks(40);
  const lateCtx = envLate.getPlayCtx();
  assert.equal(lateCtx.sinkId, "", "late setSinkId('phones') must not leave physical sink on 'phones'");
});

test("H-C offscreen: empty audiooutput list still probes setSinkId(desired) instead of falsely falling back", async () => {
  const env = createOffscreenEnv({ devices: [] });
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-hc",
    tabId: 1,
    captureId: "c-hc",
    title: "Empty List",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "phones",
  });
  await flushMicrotasks(30);
  const st = env.getMergedState("c-hc");
  assert.equal(st.playbackInfo.effectiveSinkId, "phones");
  assert.equal(st.playbackInfo.sinkFallback, false);
});

test("M-D/L-A/strict-bool offscreen: pingOffscreen checks ctxCap health, rejects missing captureId, ignores non-bool set_tts_mute", async () => {
  const env = createOffscreenEnv();
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-md",
    tabId: 1,
    captureId: "c-md",
    title: "Health",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(30);

  // L-A: missing/null captureId rejected
  const bad1 = await env.dispatchMessage({ action: "setVolume", volume: 0.1 });
  assert.equal(bad1.ok, false);
  const bad2 = await env.dispatchMessage({ action: "stopStream", captureId: null });
  assert.equal(bad2.ok, false);

  // Strict bool set_tts_mute
  const ws = env.wsInstances[0];
  const muteMsgsBefore = env.messages.filter((m) => m.action === "ttsMute").length;
  ws._emitMessage({ type: "set_tts_mute", muted: "true" });
  ws._emitMessage({ type: "set_tts_mute", muted: 1 });
  await flushMicrotasks(15);
  assert.equal(env.messages.filter((m) => m.action === "ttsMute").length, muteMsgsBefore);

  // M-D: suspended ctxCap reports alive=false
  const capCtx = env.getCapCtx();
  capCtx.state = "suspended";
  const ping = await env.dispatchMessage({ action: "pingOffscreen", captureId: "c-md" });
  assert.equal(ping.alive, false, "suspended ctxCap must not report alive=true");
});

test("M-F offscreen: crossing 1.0 -> 1.5 switches to limiter branch BEFORE boosting playGain past 1.0", async () => {
  const env = createOffscreenEnv();
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-mf",
    tabId: 1,
    captureId: "c-mf",
    title: "Crossfade",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 1.0,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(30);
  const playCtx = env.getPlayCtx();
  const src = playCtx.nodes.find((n) => n.kind === "MediaStreamAudioSourceNode");
  const playGain = [...src.outputs].find((n) => n.kind === "GainNode");
  const shaper = playCtx.nodes.find((n) => n.kind === "WaveShaperNode");
  const wetGain = [...shaper.outputs].find((n) => n.kind === "GainNode");

  env.setAudioTime(1.0);
  await env.dispatchMessage({ action: "setVolume", captureId: "c-mf", volume: 1.5 });
  const wetEvt = wetGain.gain.events.at(-1);
  const gainBoostEvt = playGain.gain.events.find((e) => e.value === 1.5);
  assert.ok(wetEvt && gainBoostEvt, "expected both limiter wet engagement and gain boost events");
  assert.ok(
    gainBoostEvt.time >= wetEvt.time,
    `gain boost (${gainBoostEvt.time}) must not start before limiter engages (${wetEvt.time})`
  );
  // Ensure direct branch does not remain at 1.0 simultaneously while gain is > 1.0
  const outputBusGain = [...wetGain.outputs].find((n) => n.kind === "GainNode");
  const directGain = playCtx.nodes.find((n) => n.kind === "GainNode" && n !== wetGain && n.outputs.has(outputBusGain));
  assert.equal(directGain.gain.getLastTarget(), 0);
});

test("M-E popup: port input is disabled while capturing", async () => {
  const env = createPopupEnv({
    initialStatus: {
      capturing: true,
      status: "streaming",
      wsConnected: true,
      port: 8799,
      playThrough: true,
      volume: 0.9,
      outputMode: "webaudio",
      sinkId: "",
      playbackReady: true,
      playbackError: null,
      playbackInfo: null,
      ttsMuted: false,
    },
  });
  await flushMicrotasks(30);
  assert.equal(env.elements.get("port").disabled, true, "#port must be locked during active capture");
});

// ── Round-3 Codex audit regressions ──
test("H-E popup: delayed stop response does NOT overwrite newer start status or kill polling", async () => {
  const stopDeferred = createDeferred();
  const env = createPopupEnv({
    onStop: () => stopDeferred.promise,
    onStart: async () => ({ ok: true }),
    initialStatus: {
      capturing: true,
      status: "streaming",
      wsConnected: true,
      port: 8799,
      playThrough: true,
      volume: 0.9,
      outputMode: "webaudio",
      sinkId: "",
      playbackReady: true,
      playbackError: null,
      playbackInfo: null,
      ttsMuted: false,
    },
  });
  await flushMicrotasks(30);

  env.elements.get("stop").dispatch("click");
  await flushMicrotasks(15);
  env.elements.get("start").dispatch("click");
  await flushMicrotasks(30);

  const statusAfterStart = env.elements.get("status").textContent;
  assert.doesNotMatch(statusAfterStart, /已停止捕获/);

  // Now the stale stop finishes
  stopDeferred.resolve({ ok: true });
  await flushMicrotasks(30);
  assert.doesNotMatch(
    env.elements.get("status").textContent,
    /已停止捕获/,
    "stale stop must never overwrite newer start session status"
  );
  // Polling must still fire
  const callsBeforePoll = env.sentMessages.filter((m) => m.action === "status").length;
  await env.timers.advance(1100);
  const callsAfterPoll = env.sentMessages.filter((m) => m.action === "status").length;
  assert.ok(callsAfterPoll > callsBeforePoll, "polling must stay active after stale stop resolves");
});

test("H-D2 background: failed setPlayThrough ack leaves setting unsynced and retries on next heartbeat", async () => {
  let failNextPlayThrough = true;
  let playThroughCalls = 0;
  const env = createBackgroundEnv({
    onOffscreenMessage: async (msg) => {
      if (msg.action === "setPlayThrough") {
        playThroughCalls++;
        if (failNextPlayThrough) {
          failNextPlayThrough = false;
          return { ok: false, error: "transient failure" };
        }
        return { ok: true };
      }
      if (msg.action === "pingOffscreen") {
        return {
          ok: true,
          alive: true,
          state: { status: "streaming", wsConnected: true, ttsMuted: false, playbackReady: true, playbackError: null, playbackInfo: null },
        };
      }
      return { ok: true };
    },
  });
  await env.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: true });
  const upd = await env.dispatchMessage({ action: "updateSettings", patch: { playThrough: false } });
  assert.equal(upd.ok, false, "failed live setPlayThrough must not falsely claim ok: true");
  assert.equal(playThroughCalls, 1);

  // Next heartbeat/status check must retry syncing unsynced playThrough
  await env.dispatchMessage({ action: "status" });
  assert.ok(playThroughCalls >= 2, "next heartbeat must retry unsynced setPlayThrough");
});

test("M-B background: failed restoreTabMute on stop is persisted and retried on subsequent stop", async () => {
  let failFirstUnmute = true;
  const env = createBackgroundEnv({
    onOffscreenMessage: async (msg) => {
      if (msg.action === "pingOffscreen") {
        return { ok: true, alive: true, state: { status: "streaming", wsConnected: true, ttsMuted: false, playbackReady: true, playbackError: null, playbackInfo: null } };
      }
      return { ok: true };
    },
  });
  await env.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: true });
  assert.equal(env.tabMap.get(1).mutedInfo.muted, true);

  const origUpdate = env.ctx.chrome.tabs.update;
  env.ctx.chrome.tabs.update = async (id, props) => {
    if (failFirstUnmute && props.muted === false) {
      failFirstUnmute = false;
      throw new Error("tab temporarily locked");
    }
    return origUpdate(id, props);
  };

  await env.dispatchMessage({ action: "stop" });
  assert.equal(env.tabMap.get(1).mutedInfo.muted, true, "first unmute threw so tab is still muted");

  // Retry via subsequent status/stop should drain pendingMuteRestores and unmute tab 1
  await env.dispatchMessage({ action: "stop" });
  assert.equal(env.tabMap.get(1).mutedInfo.muted, false, "pendingMuteRestores must unmute tab 1 on retry");
});

test("H-C2 offscreen: media mode reports playbackReady=false if ctxPlay becomes suspended during play()", async () => {
  const playDeferred = createDeferred();
  const env = createOffscreenEnv({
    onAudioElPlay: () => playDeferred.promise,
    onCtxPlayResume: async (ctx) => {
      // Simulate context suspending again on second resume attempt
      if (ctx.resumeCalls >= 2) throw new Error("audio device busy");
      ctx.state = "running";
    },
  });
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-hc2",
    tabId: 1,
    captureId: "c-hc2",
    title: "HC2",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "media",
    sinkId: "",
  });
  await flushMicrotasks(25);
  const playCtx = env.getPlayCtx();
  playCtx.state = "suspended";
  playDeferred.resolve();
  await flushMicrotasks(40);
  const st = env.getMergedState("c-hc2");
  assert.equal(st.playbackReady, false, "must not report playbackReady=true when ctxPlay suspended during play()");
  assert.ok(st.playbackError);
});

// ── Round-4 Codex audit regressions ──
test("H-D2 background: unsynced playThrough survives Service Worker restart and retries on next status", async () => {
  const sharedSession = {};
  let playThroughCalls = 0;

  const env1 = createBackgroundEnv({
    initialSession: sharedSession,
    onOffscreenMessage: async (msg) => {
      if (msg.action === "setPlayThrough") {
        playThroughCalls++;
        return { ok: false, error: "delivery failed" };
      }
      if (msg.action === "pingOffscreen") {
        return { ok: true, alive: true, state: { status: "streaming", wsConnected: true, ttsMuted: false, playbackReady: true, playbackError: null, playbackInfo: null } };
      }
      return { ok: true };
    },
  });
  await env1.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: true });
  const upd = await env1.dispatchMessage({ action: "updateSettings", patch: { playThrough: false } });
  assert.equal(upd.ok, false);
  assert.equal(playThroughCalls, 1);

  // Copy persisted session state into a brand-new simulated Service Worker instance
  const restartedSession = JSON.parse(JSON.stringify(env1.storageSession));
  let retryCalls = 0;
  const env2 = createBackgroundEnv({
    initialOffscreenExists: true,
    initialSession: restartedSession,
    tabs: [{ id: 1, title: "T", url: "https://example.com", mutedInfo: { muted: true, extensionId: "ext-livetranslate-test" } }],
    onOffscreenMessage: async (msg) => {
      if (msg.action === "setPlayThrough" && msg.playThrough === false) {
        retryCalls++;
        return { ok: true };
      }
      if (msg.action === "pingOffscreen") {
        return { ok: true, alive: true, state: { status: "streaming", wsConnected: true, ttsMuted: false, playbackReady: true, playbackError: null, playbackInfo: null } };
      }
      return { ok: true };
    },
  });
  await env2.dispatchMessage({ action: "status" });
  await flushMicrotasks(40);
  assert.ok(retryCalls >= 1, "restarted Service Worker must retry unsynced playThrough from storage.session");
});

test("H-C2 offscreen: ctxPlay statechange to running while play() is pending must NOT report playbackReady=true", async () => {
  const playDeferred = createDeferred();
  const env = createOffscreenEnv({
    onAudioElPlay: () => playDeferred.promise,
  });
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-hc2b",
    tabId: 1,
    captureId: "c-hc2b",
    title: "HC2 Pending",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "media",
    sinkId: "",
  });
  await flushMicrotasks(25);
  const playCtx = env.getPlayCtx();
  playCtx.state = "suspended";
  playCtx.dispatchEvent("statechange");
  playCtx.state = "running";
  playCtx.dispatchEvent("statechange");
  await flushMicrotasks(25);
  const st = env.getMergedState("c-hc2b");
  assert.equal(st.playbackReady, false, "must not report playbackReady=true while play() is still pending");
});

test("H-F background: stop executes promptly even when a 2.5s media playThrough sync is in flight", async () => {
  const slowPlayThrough = createDeferred();
  const env = createBackgroundEnv({
    onOffscreenMessage: async (msg) => {
      if (msg.action === "setPlayThrough") {
        return await slowPlayThrough.promise;
      }
      if (msg.action === "pingOffscreen") {
        return { ok: true, alive: true, state: { status: "streaming", wsConnected: true, ttsMuted: false, playbackReady: false, playbackError: null, playbackInfo: null } };
      }
      return { ok: true };
    },
  });
  await env.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: false });
  // Kick off slow live toggle (do NOT await)
  const ptPromise = env.dispatchMessage({ action: "updateSettings", patch: { playThrough: true } });
  await flushMicrotasks(15);
  // Queue status poll and stop while slowPlayThrough is still pending
  const stopResp = await env.dispatchMessage({ action: "stop" });
  assert.equal(stopResp.ok, true, "stop must complete without waiting on hung setPlayThrough");
  assert.ok(env.sentToOffscreen.some((m) => m.action === "stopStream"));
  slowPlayThrough.resolve({ ok: true });
  await ptPromise;
});

test("H-C2 offscreen: switching webaudio -> media while play() is pending reports playbackReady=false on pingOffscreen", async () => {
  const playDeferred = createDeferred();
  const env = createOffscreenEnv({ onAudioElPlay: () => playDeferred.promise });
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-hc2c",
    tabId: 1,
    captureId: "c-hc2c",
    title: "HC2 Switch",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(30);
  const pingBefore = await env.dispatchMessage({ action: "pingOffscreen", captureId: "c-hc2c" });
  assert.equal(pingBefore.state.playbackReady, true);

  const modeP = env.dispatchMessage({ action: "setOutputMode", captureId: "c-hc2c", outputMode: "media" });
  await flushMicrotasks(25);
  const pingDuring = await env.dispatchMessage({ action: "pingOffscreen", captureId: "c-hc2c" });
  assert.equal(pingDuring.state.playbackReady, false, "pingOffscreen must report playbackReady=false while media play() is pending");
  playDeferred.resolve();
  await modeP;
});

test("H-F background: queued stop executes immediately even when startCapture() has a slow unsynced playThrough", async () => {
  const slowStartStream = createDeferred();
  const slowPlayThrough = createDeferred();
  const env = createBackgroundEnv({
    onOffscreenMessage: async (msg) => {
      if (msg.action === "startStream") return await slowStartStream.promise;
      if (msg.action === "setPlayThrough") return await slowPlayThrough.promise;
      return { ok: true };
    },
  });
  const startP = env.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: false });
  await flushMicrotasks(15);
  // Queue a live change before start finishes
  const updP = env.dispatchMessage({ action: "updateSettings", patch: { playThrough: true } });
  await flushMicrotasks(10);
  // Queue stop before startStream finishes
  const stopP = env.dispatchMessage({ action: "stop" });
  slowStartStream.resolve({ ok: true });
  const stopResp = await stopP;
  assert.equal(stopResp.ok, true, "stop must not block on slow post-start live sync");
  assert.ok(env.sentToOffscreen.some((m) => m.action === "stopStream"));
  assert.equal(
    env.sentToOffscreen.some((m) => m.action === "setPlayThrough"),
    false,
    "queued stop must suppress post-start enqueueLiveSync via entryStopEpoch"
  );
  slowPlayThrough.resolve({ ok: true });
  await Promise.allSettled([startP, updP]);
});

test("H-E popup: when stop AND follow-up status both fail, popup unlocks and starts polling", async () => {
  const startDeferred = createDeferred();
  let statusCalls = 0;
  const env = createPopupEnv({
    onStart: () => startDeferred.promise,
    onStop: async () => ({ ok: false, error: "stop failed" }),
    onStatus: async () => {
      statusCalls++;
      if (statusCalls >= 2) throw new Error("status unavailable");
      return {
        capturing: false,
        status: "idle",
        wsConnected: false,
        port: 8799,
        playThrough: true,
        volume: 0.9,
        outputMode: "webaudio",
        sinkId: "",
        playbackReady: false,
        playbackError: null,
        playbackInfo: null,
        ttsMuted: false,
      };
    },
  });
  await flushMicrotasks(25);
  env.elements.get("start").dispatch("click");
  await flushMicrotasks(15);
  env.elements.get("stop").dispatch("click");
  await flushMicrotasks(25);
  assert.equal(env.elements.get("start").disabled, false, "start button should unlock after stop failure recovery");
  const pollsBefore = env.sentMessages.filter((m) => m.action === "status").length;
  await env.timers.advance(1100);
  const pollsAfter = env.sentMessages.filter((m) => m.action === "status").length;
  assert.ok(pollsAfter > pollsBefore, "polling must recover automatically after stop failure");
  startDeferred.resolve({ ok: true });
  await flushMicrotasks(20);
});

// ── Phase 2 Pre-Push Audit Regressions (H1, H3, M1, M2, M3, M4, L1, L2, L3, NEW-1..NEW-7, permissions.js) ──

test("H1 background: storage.session.set failure aborts start before muting tab or starting offscreen", async () => {
  let failSessionWrite = true;
  const env = createBackgroundEnv({
    onSessionSet: async () => {
      if (failSessionWrite) throw new Error("session quota exceeded");
    },
  });
  const resp = await env.dispatchMessage({
    action: "start",
    tabId: 1,
    port: 8799,
    playThrough: true,
    volume: 0.9,
  });
  assert.equal(resp.ok, false, "start must fail when critical storage.session.set fails");
  assert.match(resp.error, /session quota exceeded|会话状态/);
  assert.equal(env.getCreateDocCount(), 0, "must not create offscreen document if critical session save failed");
  assert.equal(
    env.sentToOffscreen.some((m) => m.action === "startStream"),
    false,
    "must not send startStream when session persistence fails"
  );
  assert.equal(env.tabMap.get(1).mutedInfo.muted, false, "tab must remain unmuted after aborted start");
  failSessionWrite = false;
  const st = await env.dispatchMessage({ action: "status" });
  assert.equal(st.capturing, false);
});

test("H1 background: cold SW restart with !capturing tears down orphaned offscreen and restores extension-muted tab", async () => {
  const env = createBackgroundEnv({
    initialOffscreenExists: true,
    initialSession: {}, // lost/empty session state -> !state.capturing
    tabs: [
      { id: 1, title: "Orphaned Muted Tab", url: "https://example.com", mutedInfo: { muted: true, extensionId: "ext-livetranslate-test" } },
      { id: 2, title: "User Muted Tab", url: "https://example.org", mutedInfo: { muted: true, extensionId: "other-ext" } },
    ],
  });
  const st = await env.dispatchMessage({ action: "status" });
  assert.equal(st.capturing, false);
  assert.equal(env.getCloseDocCount(), 1, "orphaned offscreen document must be closed on cold wake");
  assert.equal(env.tabMap.get(1).mutedInfo.muted, false, "extension-muted tab must be restored");
  assert.equal(env.tabMap.get(2).mutedInfo.muted, true, "tab muted by another actor must not be touched");
});

test("H3 background: stop during hung getMediaStreamId aborts start cleanly without sending startStream", async () => {
  const streamIdCalled = createDeferred();
  const hungStreamId = createDeferred();
  const env = createBackgroundEnv({
    onGetMediaStreamId: () => {
      streamIdCalled.resolve();
      return hungStreamId.promise;
    },
  });
  const startP = env.dispatchMessage({
    action: "start",
    tabId: 1,
    port: 8799,
    playThrough: true,
  });
  await streamIdCalled.promise;
  await flushMicrotasks(5);

  const stopResp = await env.dispatchMessage({ action: "stop" });
  assert.equal(stopResp.ok, true, "stop must resolve immediately without waiting for getMediaStreamId");
  const startResp = await startP;
  assert.equal(startResp.ok, false);
  assert.equal(startResp.cancelled, true, "aborted start must report cancelled: true");
  assert.equal(
    env.sentToOffscreen.some((m) => m.action === "startStream"),
    false,
    "startStream must never be sent after stop cancelled getMediaStreamId"
  );
  assert.equal(env.tabMap.get(1).mutedInfo.muted, false);
  // Resolving stale getMediaStreamId later must remain a no-op
  hungStreamId.resolve("late-stream-id");
  await flushMicrotasks(20);
  const st = await env.dispatchMessage({ action: "status" });
  assert.equal(st.capturing, false);
  assert.equal(st.status, "idle");
});

test("H3 background: stop during hung startStream cancels immediately without waiting 10s", async () => {
  const startStreamCalled = createDeferred();
  const hungStartStream = createDeferred();
  const env = createBackgroundEnv({
    onOffscreenMessage: async (msg) => {
      if (msg.action === "startStream") {
        startStreamCalled.resolve();
        return await hungStartStream.promise;
      }
      return { ok: true };
    },
  });
  const startP = env.dispatchMessage({
    action: "start",
    tabId: 1,
    port: 8799,
    playThrough: true,
  });
  await startStreamCalled.promise;
  await flushMicrotasks(5);
  assert.equal(env.sentToOffscreen.some((m) => m.action === "startStream"), true);

  // Stop without advancing 10s timer
  const stopResp = await env.dispatchMessage({ action: "stop" });
  assert.equal(stopResp.ok, true, "stop must not block behind 10s startStream timeout");
  const startResp = await startP;
  assert.equal(startResp.ok, false);
  assert.equal(startResp.cancelled, true);
  assert.equal(env.tabMap.get(1).mutedInfo.muted, false, "tab mute must be restored when startStream is cancelled");
  assert.ok(env.getCloseDocCount() >= 1, "offscreen document must be closed");
  const st = await env.dispatchMessage({ action: "status" });
  assert.equal(st.capturing, false);
  assert.equal(st.status, "idle");
  hungStartStream.resolve({ ok: true });
  await flushMicrotasks(10);
});

test("M1 background: 12 rapid volume drags during slow setPlayThrough do not spam duplicate setPlayThrough", async () => {
  const slowPlayThrough = createDeferred();
  let playThroughCount = 0;
  const volumeCalls = [];
  const env = createBackgroundEnv({
    onOffscreenMessage: async (msg) => {
      if (msg.action === "setPlayThrough") {
        playThroughCount++;
        return await slowPlayThrough.promise;
      }
      if (msg.action === "setVolume") {
        volumeCalls.push(msg.volume);
        return { ok: true };
      }
      return { ok: true };
    },
  });
  await env.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: false, volume: 0.9 });

  // Kick off slow playThrough toggle (do not await)
  const ptPromise = env.dispatchMessage({ action: "updateSettings", patch: { playThrough: true } });
  await flushMicrotasks(15);
  assert.equal(playThroughCount, 1);

  // Fire 12 rapid volume drags while setPlayThrough is still pending
  const volPromises = [];
  for (let i = 1; i <= 12; i++) {
    const v = Number((0.3 + i * 0.1).toFixed(2));
    volPromises.push(env.dispatchMessage({ action: "updateSettings", patch: { volume: v }, persist: false }));
  }
  await Promise.all(volPromises);
  await flushMicrotasks(20);

  assert.equal(playThroughCount, 1, "volume drags must NEVER trigger duplicate setPlayThrough calls");
  assert.ok(volumeCalls.length >= 1, "volume updates must still flow unblocked while pipeline sync is busy");
  assert.ok(Math.abs(volumeCalls.at(-1) - 1.5) < 1e-6, "latest volume must reach offscreen");

  slowPlayThrough.resolve({ ok: true });
  const ptRes = await ptPromise;
  assert.equal(ptRes.ok, true);
  assert.equal(playThroughCount, 1);
});

test("M2 offscreen + background: truthful { ok: false, retryable } acks and bounded retry vs permanent stop", async () => {
  // Part A: Offscreen returns retryable: false when setSinkId API is unsupported
  const offNoSink = createOffscreenEnv({ audioCtxSupportsSetSinkId: false });
  await offNoSink.dispatchMessage({
    action: "startStream",
    streamId: "s-m2-nosink",
    tabId: 1,
    captureId: "c-m2-nosink",
    title: "T",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(30);
  const noSinkAck = await offNoSink.dispatchMessage({
    action: "setSinkId",
    captureId: "c-m2-nosink",
    sinkId: "phones",
  });
  assert.equal(noSinkAck.ok, false);
  assert.equal(noSinkAck.retryable, false, "unsupported setSinkId must report retryable: false");

  // Part B: Offscreen returns retryable: true on transient resume failure
  let failResume = false;
  const offTransient = createOffscreenEnv({
    onCtxPlayResume: async (ctx) => {
      if (failResume) throw new Error("audio device busy");
      ctx.state = "running";
    },
  });
  await offTransient.dispatchMessage({
    action: "startStream",
    streamId: "s-m2-tr",
    tabId: 1,
    captureId: "c-m2-tr",
    title: "T",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(30);
  failResume = true;
  offTransient.getPlayCtx().state = "suspended";
  const transientAck = await offTransient.dispatchMessage({
    action: "setSinkId",
    captureId: "c-m2-tr",
    sinkId: "phones",
  });
  assert.equal(transientAck.ok, false);
  assert.equal(transientAck.retryable, true, "transient resume error must report retryable: true");

  // Part C: Background bounds retryable failures at MAX_LIVE_SYNC_RETRIES (3) and stops immediately on retryable: false
  let sinkCalls = 0;
  let retryableMode = true;
  const bg = createBackgroundEnv({
    onOffscreenMessage: async (msg) => {
      if (msg.action === "setSinkId") {
        sinkCalls++;
        return { ok: false, retryable: retryableMode, error: retryableMode ? "transient sink err" : "unsupported sink" };
      }
      if (msg.action === "pingOffscreen") {
        return { ok: true, alive: true, state: { status: "streaming", wsConnected: true, ttsMuted: false, playbackReady: false, playbackError: null, playbackInfo: null } };
      }
      return { ok: true };
    },
  });
  await bg.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: true, sinkId: "" });
  const r1 = await bg.dispatchMessage({ action: "updateSettings", patch: { sinkId: "phones" } });
  assert.equal(r1.ok, false);
  assert.equal(sinkCalls, 1);
  // syncedVersions.sinkId must remain behind fieldVersions.sinkId
  assert.ok(bg.storageSession.captureState.syncedVersions.sinkId < bg.storageSession.captureState.fieldVersions.sinkId);

  // Retry 2 (attempt #2) on status check
  await bg.dispatchMessage({ action: "status" });
  await flushMicrotasks(20);
  assert.equal(sinkCalls, 2);

  // Backoff active (5000ms) after attempt #2 -> immediate status does not spam
  await bg.dispatchMessage({ action: "status" });
  await flushMicrotasks(20);
  assert.equal(sinkCalls, 2, "must honor backoff before 3rd retry");

  // Advance clock past 5000ms backoff -> attempt #3
  await bg.timers.advance(5100);
  await bg.dispatchMessage({ action: "status" });
  await flushMicrotasks(20);
  assert.equal(sinkCalls, 3);

  // Further status checks even after backoff must NOT exceed MAX_LIVE_SYNC_RETRIES (3)
  await bg.timers.advance(6000);
  await bg.dispatchMessage({ action: "status" });
  await flushMicrotasks(20);
  assert.equal(sinkCalls, 3, "transient retries must be bounded at 3 attempts");

  // Permanent error (retryable: false) on new edit must stop after 1 attempt
  retryableMode = false;
  sinkCalls = 0;
  const rPerm = await bg.dispatchMessage({ action: "updateSettings", patch: { sinkId: "dac-b" } });
  assert.equal(rPerm.ok, false);
  assert.equal(sinkCalls, 1);
  await bg.timers.advance(10000);
  await bg.dispatchMessage({ action: "status" });
  await flushMicrotasks(20);
  assert.equal(sinkCalls, 1, "permanent retryable: false error must never retry");
});

test("M3 + NEW-6 offscreen: media play() timeout with synced fake clock falls back to Web Audio with active output", async () => {
  const neverPlay = createDeferred();
  const env = createOffscreenEnv({
    onAudioElPlay: () => neverPlay.promise,
  });
  const ack = await env.dispatchMessage({
    action: "startStream",
    streamId: "s-m3-real",
    tabId: 1,
    captureId: "c-m3-real",
    title: "M3 Real Deadline",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "media",
    sinkId: "phones",
  });
  assert.equal(ack.ok, true);
  await flushMicrotasks(25);

  // Advance synced fake clock past media play() budget (3500ms) while staying within total 5000ms + reserve
  await env.timers.advance(3600);
  await flushMicrotasks(40);

  const st = env.getMergedState("c-m3-real");
  assert.equal(st.playbackReady, true, "fallback to Web Audio must succeed with reserved deadline budget");
  assert.deepEqual(env.getActiveOutputs(), ["webaudio"], "Web Audio must be the active output after media play() timeout");
  assert.equal(st.playbackInfo.outputMode, "webaudio");
  assert.equal(st.playbackInfo.effectiveSinkId, "phones");
  assert.match(st.playbackError, /回退 Web Audio/);
});

test("M4 + NEW-2 offscreen: media mode decouples ctxPlay sink & ignores ctxPlay.onsinkchange; webaudio startup falls back on unplugged saved sink", async () => {
  // Part A: media mode decouples ctxPlay from requestedSinkId & ignores ctxPlay.onsinkchange
  const ctorConfigs = [];
  const envMedia = createOffscreenEnv({
    onCtxPlayCtor: (cfg) => ctorConfigs.push(cfg),
  });
  await envMedia.dispatchMessage({
    action: "startStream",
    streamId: "s-m4a",
    tabId: 1,
    captureId: "c-m4a",
    title: "M4 Media",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "media",
    sinkId: "phones",
  });
  await flushMicrotasks(30);

  assert.equal(ctorConfigs.length, 1);
  assert.equal(ctorConfigs[0].sinkId, undefined, "media mode must NOT bind ctxPlay to requestedSinkId");
  assert.equal(envMedia.playAudioEl.sinkId, "phones", "media mode must route playAudioEl to requestedSinkId");

  const playCtx = envMedia.getPlayCtx();
  playCtx.sinkId = "wrong-ctx-sink";
  playCtx.dispatchEvent("sinkchange");
  await flushMicrotasks(20);
  const stMedia = envMedia.getMergedState("c-m4a");
  assert.equal(stMedia.playbackInfo.effectiveSinkId, "phones", "ctxPlay.onsinkchange must be ignored in media mode");

  // Part B: M4 devicechange listener registered even if initial resume() fails -> recovers on replug
  let blockResume = true;
  const envReplug = createOffscreenEnv({
    onCtxPlayResume: async (ctx) => {
      if (blockResume) throw new Error("no active device");
      ctx.state = "running";
    },
  });
  await envReplug.dispatchMessage({
    action: "startStream",
    streamId: "s-m4b",
    tabId: 1,
    captureId: "c-m4b",
    title: "M4 Replug",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(30);
  assert.equal(envReplug.getMergedState("c-m4b").playbackReady, false);

  blockResume = false;
  envReplug.triggerDeviceChange();
  await flushMicrotasks(40);
  assert.equal(envReplug.getMergedState("c-m4b").playbackReady, true, "devicechange must recover after initial resume() failure");

  // Part C: NEW-2 webaudio startup falls back to default sink when saved sink is unplugged
  const envUnplugged = createOffscreenEnv({
    devices: [{ kind: "audiooutput", deviceId: "default", label: "Default" }],
  });
  await envUnplugged.dispatchMessage({
    action: "startStream",
    streamId: "s-new2a",
    tabId: 1,
    captureId: "c-new2a",
    title: "NEW-2 Unplugged",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "unplugged-dac",
  });
  await flushMicrotasks(35);
  const stUnplugged = envUnplugged.getMergedState("c-new2a");
  assert.equal(stUnplugged.playbackReady, true, "webaudio startup must succeed on default sink when saved sink is unplugged");
  assert.equal(stUnplugged.playbackInfo.effectiveSinkId, "");
  assert.equal(stUnplugged.playbackInfo.sinkFallback, true);
  assert.deepEqual(envUnplugged.getActiveOutputs(), ["webaudio"]);

  // Part D: NEW-2 webaudio startup falls back to default sink when AudioContext({ sinkId }) fails resume()
  const envResumeFail = createOffscreenEnv({
    onCtxPlayResume: async (ctx) => {
      if (ctx.sinkId === "phones") throw new Error("sink resume rejected");
      ctx.state = "running";
    },
  });
  await envResumeFail.dispatchMessage({
    action: "startStream",
    streamId: "s-new2b",
    tabId: 1,
    captureId: "c-new2b",
    title: "NEW-2 Resume Fallback",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "phones",
  });
  await flushMicrotasks(40);
  const stResumeFb = envResumeFail.getMergedState("c-new2b");
  assert.equal(stResumeFb.playbackReady, true, "webaudio startup must fall back to default sink when sink-bound resume fails");
  assert.equal(stResumeFb.playbackInfo.effectiveSinkId, "");
  assert.equal(stResumeFb.playbackInfo.sinkFallback, true);
  assert.deepEqual(envResumeFail.getActiveOutputs(), ["webaudio"]);
});

test("L1, L2 & NEW-7 popup: initial status retry unlocks #port, sinkId syncs, stale initial status ignored after stop, invalid port resets", async () => {
  // L1: initial status fails once, then succeeds on retry and unlocks #port
  let statusAttempt = 0;
  const envL1 = createPopupEnv({
    onStatus: async () => {
      statusAttempt++;
      if (statusAttempt === 1) throw new Error("SW waking up");
      return {
        capturing: false,
        status: "idle",
        wsConnected: false,
        port: 8799,
        playThrough: true,
        volume: 0.9,
        outputMode: "webaudio",
        sinkId: "",
        playbackReady: false,
        playbackError: null,
        playbackInfo: null,
        ttsMuted: false,
      };
    },
  });
  await flushMicrotasks(25);
  assert.equal(envL1.elements.get("port").disabled, true, "#port must stay locked until status resolves");
  await envL1.timers.advance(550);
  await flushMicrotasks(25);
  assert.equal(statusAttempt, 2, "loadInitialStatus must retry after initial failure");
  assert.equal(envL1.elements.get("port").disabled, false, "#port must unlock once retry succeeds");

  // NEW-7: out-of-range port resets cleanly and displays error
  envL1.elements.get("port").value = "99999";
  envL1.elements.get("port").dispatch("change");
  await flushMicrotasks(25);
  assert.equal(String(envL1.elements.get("port").value), "8799", "invalid port must reset to valid port");
  assert.match(envL1.elements.get("status").textContent, /1–65535/);

  // L2: syncControlsFromStatus syncs sinkId during capture
  const envL2Sync = createPopupEnv({
    initialLocal: { sinkId: "" },
    devices: [
      { kind: "audiooutput", deviceId: "default", label: "Default" },
      { kind: "audiooutput", deviceId: "dac-b", label: "USB DAC B" },
    ],
    initialStatus: {
      capturing: true,
      status: "streaming",
      wsConnected: true,
      port: 8799,
      playThrough: true,
      volume: 0.9,
      outputMode: "webaudio",
      sinkId: "dac-b",
      playbackReady: true,
      playbackError: null,
      playbackInfo: null,
      ttsMuted: false,
    },
  });
  await flushMicrotasks(30);
  assert.equal(envL2Sync.elements.get("sinkId").value, "dac-b", "sinkId select must sync from capturing status");

  // L2: slow initial status resolving AFTER Stop click must be ignored
  const slowInitial = createDeferred();
  const envL2Race = createPopupEnv({
    onStatus: () => slowInitial.promise,
  });
  await flushMicrotasks(15);
  envL2Race.elements.get("stop").dispatch("click");
  await flushMicrotasks(25);
  assert.match(envL2Race.elements.get("status").textContent, /已停止捕获/);

  const statusCallsBefore = envL2Race.sentMessages.filter((m) => m.action === "status").length;
  slowInitial.resolve({
    capturing: true,
    status: "streaming",
    wsConnected: true,
    title: "Stale Tab",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(30);
  assert.match(
    envL2Race.elements.get("status").textContent,
    /已停止捕获/,
    "stale initial status must not overwrite stop result"
  );
  await envL2Race.timers.advance(1500);
  const statusCallsAfter = envL2Race.sentMessages.filter((m) => m.action === "status").length;
  assert.equal(statusCallsAfter, statusCallsBefore, "stale initial status must not restart polling after stop");
});

test("L3 offscreen: duplicate setTtsMuted(false) and repeated ws.onclose reconnects are idempotent no-ops", async () => {
  const env = createOffscreenEnv({ wsAutoOpen: false });
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-l3",
    tabId: 1,
    captureId: "c-l3",
    title: "L3 Reconnect",
    url: "https://example.com",
    port: 8799,
    playThrough: true,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(30);

  const playCtx = env.getPlayCtx();
  const src = playCtx.nodes.find((n) => n.kind === "MediaStreamAudioSourceNode");
  const playGain = [...src.outputs].find((n) => n.kind === "GainNode");

  env.setAudioTime(1.0);
  await env.dispatchMessage({ action: "setVolume", captureId: "c-l3", volume: 1.3 });
  const gainEventsBefore = playGain.gain.events.length;
  const ttsMsgsBefore = env.messages.filter((m) => m.action === "ttsMute").length;

  // Trigger multiple ws.onclose cycles while already unmuted (ttsMuted === false)
  env.wsInstances[0]._emitClose();
  await env.timers.advance(2100);
  env.wsInstances[1]._emitClose();
  await env.timers.advance(2100);
  env.wsInstances[2]._emitMessage({ type: "set_tts_mute", muted: false });
  await flushMicrotasks(20);

  assert.equal(
    env.messages.filter((m) => m.action === "ttsMute").length,
    ttsMsgsBefore,
    "duplicate setTtsMuted(false) / ws.onclose must not spam ttsMute messages"
  );
  assert.equal(
    playGain.gain.events.length,
    gainEventsBefore,
    "idempotent setTtsMuted(false) must not snap or reschedule playGain"
  );
});

test("NEW-1 background: cold-start start message preserves user args even when session has non-zero fieldVersions", async () => {
  const env = createBackgroundEnv({
    initialSession: {
      captureState: {
        capturing: false,
        status: "idle",
        port: 8799,
        playThrough: true,
        volume: 0.5,
        outputMode: "webaudio",
        sinkId: "",
        settingsVersion: 5,
        fieldVersions: { port: 1, playThrough: 2, volume: 3, outputMode: 4, sinkId: 5 },
        syncedVersions: { playThrough: 2, volume: 3, outputMode: 4, sinkId: 5 },
      },
    },
  });

  // Immediately dispatch start on cold SW BEFORE initPromise finishes
  const startResp = await env.dispatchMessage({
    action: "start",
    tabId: 1,
    port: 9001,
    playThrough: false,
    volume: 1.35,
    outputMode: "media",
    sinkId: "dac-b",
  });
  assert.equal(startResp.ok, true);
  const startStreamMsg = env.sentToOffscreen.find((m) => m.action === "startStream");
  assert.ok(startStreamMsg);
  assert.equal(startStreamMsg.port, 9001);
  assert.equal(startStreamMsg.playThrough, false);
  assert.equal(startStreamMsg.volume, 1.35);
  assert.equal(startStreamMsg.outputMode, "media");
  assert.equal(startStreamMsg.sinkId, "dac-b");
});

test("NEW-3 background: failed setPlayThrough neither leaves tab muted in silence nor unmuted with echo", async () => {
  let failSetPlayThrough = true;
  const env = createBackgroundEnv({
    onOffscreenMessage: async (msg) => {
      if (msg.action === "setPlayThrough" && failSetPlayThrough) {
        return { ok: false, retryable: true, error: "playback switch failed" };
      }
      return { ok: true };
    },
  });

  // Case 1: Start with playThrough=false (tab unmuted), toggle ON fails -> tab must STAY unmuted (no silence)
  await env.dispatchMessage({ action: "start", tabId: 1, port: 8799, playThrough: false });
  assert.equal(env.tabMap.get(1).mutedInfo.muted, false);
  const onFail = await env.dispatchMessage({ action: "updateSettings", patch: { playThrough: true } });
  assert.equal(onFail.ok, false);
  assert.equal(
    env.tabMap.get(1).mutedInfo.muted,
    false,
    "failed setPlayThrough(true) must not mute tab and leave user in silence"
  );

  // Case 2: Now let ON succeed (tab gets muted), then fail OFF -> tab must STAY muted (no double-audio echo)
  failSetPlayThrough = false;
  const onOk = await env.dispatchMessage({ action: "updateSettings", patch: { playThrough: true } });
  assert.equal(onOk.ok, true);
  assert.equal(env.tabMap.get(1).mutedInfo.muted, true);

  failSetPlayThrough = true;
  const offFail = await env.dispatchMessage({ action: "updateSettings", patch: { playThrough: false } });
  assert.equal(offFail.ok, false);
  assert.equal(
    env.tabMap.get(1).mutedInfo.muted,
    true,
    "failed setPlayThrough(false) must keep tab muted to prevent double-audio echo"
  );
});

test("NEW-4 offscreen: transient ctxCap suspended recovers via resume() instead of killing capture", async () => {
  const env = createOffscreenEnv();
  await env.dispatchMessage({
    action: "startStream",
    streamId: "s-new4",
    tabId: 1,
    captureId: "c-new4",
    title: "NEW-4",
    url: "https://example.com",
    port: 8799,
    playThrough: false,
    volume: 0.9,
    outputMode: "webaudio",
    sinkId: "",
  });
  await flushMicrotasks(30);

  const capCtx = env.getCapCtx();
  const resumeBefore = capCtx.resumeCalls;
  capCtx.state = "suspended";
  capCtx.dispatchEvent("statechange");
  await flushMicrotasks(30);

  assert.ok(capCtx.resumeCalls > resumeBefore, "ctxCap suspended must attempt resume()");
  assert.equal(capCtx.state, "running");
  assert.notEqual(env.getMergedState("c-new4").status, "error", "recovered ctxCap must not report fatal error");
});

test("permissions.js runtime: grant stops track immediately & lists outputs; deny/errors handled; close button works", async () => {
  // 1. Grant with named audiooutput devices
  const envOk = createPermissionsEnv();
  envOk.elements.get("grantBtn").dispatch("click");
  await flushMicrotasks(25);
  assert.equal(envOk.getGUMCalls(), 1);
  assert.equal(envOk.createdTracks.length, 1);
  assert.equal(envOk.createdTracks[0].stopped, true, "temporary audio track must be stopped immediately after grant");
  assert.equal(envOk.elements.get("grantBtn").disabled, false);
  assert.equal(envOk.elements.get("result").className, "ok");
  assert.match(envOk.elements.get("result").textContent, /2 个输出设备/);
  assert.equal(envOk.elements.get("deviceList").children.length, 2);
  assert.equal(envOk.elements.get("deviceList").style.display, "block");

  // Close button triggers window.close()
  envOk.elements.get("closeBtn").dispatch("click");
  assert.equal(envOk.wasWindowClosed(), true);

  // 2. Grant when enumerateDevices throws still stops temporary track
  const envEnumFail = createPermissionsEnv({
    onEnumerateDevices: async () => {
      throw new Error("enum crash");
    },
  });
  envEnumFail.elements.get("grantBtn").dispatch("click");
  await flushMicrotasks(25);
  assert.equal(envEnumFail.createdTracks[0].stopped, true, "track must stop even if enumerateDevices throws");
  assert.equal(envEnumFail.elements.get("result").className, "err");
  assert.equal(envEnumFail.elements.get("grantBtn").disabled, false);

  // 3. Deny (NotAllowedError)
  const envDeny = createPermissionsEnv({
    onGetUserMedia: async () => {
      const err = new Error("Permission dismissed");
      err.name = "NotAllowedError";
      throw err;
    },
  });
  envDeny.elements.get("grantBtn").dispatch("click");
  await flushMicrotasks(25);
  assert.equal(envDeny.elements.get("result").className, "err");
  assert.match(envDeny.elements.get("result").textContent, /权限被拒绝/);
  assert.equal(envDeny.elements.get("grantBtn").disabled, false);

  // 4. NotFoundError
  const envNotFound = createPermissionsEnv({
    onGetUserMedia: async () => {
      const err = new Error("No mic");
      err.name = "NotFoundError";
      throw err;
    },
  });
  envNotFound.elements.get("grantBtn").dispatch("click");
  await flushMicrotasks(25);
  assert.equal(envNotFound.elements.get("result").className, "err");
  assert.match(envNotFound.elements.get("result").textContent, /未检测到可用的麦克风设备/);
});

// ── Execute all tests ──
let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`PASS ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}`);
    console.error(err?.stack || err);
    failed++;
  }
}
console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${tests.length})`);
if (failed > 0) process.exit(1);
