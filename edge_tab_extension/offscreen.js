// LiveTranslate Edge Tab Audio — offscreen 文档
// getUserMedia(tab) → AudioWorklet(16kHz 单声道, 音频线程) → WebSocket(ws://127.0.0.1:PORT)
// 可选回放：ctxPlay(48kHz 默认采样率) 全质量播放到默认输出设备（耳机，默认开启）
// 使用 AudioWorklet 而非 ScriptProcessor：采集不受主线程抖动影响，ASR 无断音

let ctxCap = null;
let ctxPlay = null;
let stream = null;
let ws = null;
let sourceCapNode = null;
let sourcePlayNode = null;
let workletNode = null;
let muteGain = null;
let playGain = null;
let currentPort = 8799;
let hello = {};
let reconnectTimer = null;
let captureId = null;
let userVolume = 0.9;
let ttsMuted = false;

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.action === "startStream") {
    start(msg.streamId, msg).catch((err) => {
      report({ status: "error", wsConnected: false, error: String(err && err.message ? err.message : err) });
    });
  } else if (msg.action === "stopStream") {
    teardown();
  } else if (msg.action === "setVolume") {
    userVolume = Math.min(1, Math.max(0, Number(msg.volume) || 0));
    if (playGain && !ttsMuted) {
      playGain.gain.value = userVolume;
    }
    report({ volume: userVolume });
  }
});

function report(state) {
  try {
    chrome.runtime.sendMessage({ action: "internalStatus", captureId, state }).catch(() => {});
  } catch (e) {
    // ignore
  }
}

function setTtsMuted(muted) {
  ttsMuted = muted;
  if (playGain) playGain.gain.value = ttsMuted ? 0 : userVolume;
  chrome.runtime.sendMessage({ action: "ttsMute", captureId, muted: ttsMuted }).catch(() => {});
  report({ ttsMuted });
}

async function start(streamId, meta) {
  await teardown();
  captureId = meta.captureId;
  currentPort = Number(meta.port) || 8799;
  const playThrough = meta.playThrough === true;
  userVolume = Math.min(1, Math.max(0, Number(meta.volume ?? 0.9) || 0));
  hello = {
    title: meta.title || "",
    url: meta.url || "",
    tabId: meta.tabId || null,
    sampleRate: 16000,
  };

  stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: streamId,
      },
    },
  });
  for (const track of stream.getAudioTracks()) {
    track.addEventListener("ended", () => {
      report({ status: "stopped", wsConnected: false });
      teardown();
    });
  }

  const AudioCtx = window.AudioContext || window.webkitAudioContext;

  // ── 识别路径：AudioWorklet(16kHz 单声道) → 主线程转发 → WebSocket ──
  ctxCap = new AudioCtx({ sampleRate: 16000 });
  sourceCapNode = ctxCap.createMediaStreamSource(stream);
  await ctxCap.audioWorklet.addModule("capture_worklet.js");
  workletNode = new AudioWorkletNode(ctxCap, "capture-processor", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
  });
  workletNode.port.onmessage = (e) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(e.data);
      } catch (err) {
        // ignore send errors; onclose will reconnect
      }
    }
  };

  // AudioWorkletNode 需要连接到一个"静音终点"才会持续被拉取，且不能把声音回放出去
  muteGain = ctxCap.createGain();
  muteGain.gain.value = 0;
  sourceCapNode.connect(workletNode);
  workletNode.connect(muteGain);
  muteGain.connect(ctxCap.destination);

  // ── 可选回放路径：全质量（默认采样率，通常 48kHz）→ 耳机 ──
  if (playThrough) {
    ctxPlay = new AudioCtx();
    sourcePlayNode = ctxPlay.createMediaStreamSource(stream);
    playGain = ctxPlay.createGain();
    playGain.gain.value = ttsMuted ? 0 : userVolume;
    sourcePlayNode.connect(playGain);
    playGain.connect(ctxPlay.destination);
  }

  connectWS();
  report({ status: "streaming", wsConnected: ws && ws.readyState === WebSocket.OPEN, title: hello.title, url: hello.url, error: null, playThrough, volume: userVolume, ttsMuted });
}

function connectWS() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (!stream) return; // 已停止
  const url = "ws://127.0.0.1:" + currentPort + "/";
  try {
    ws = new WebSocket(url);
  } catch (e) {
    scheduleReconnect();
    return;
  }
  const connection = ws;
  connection.binaryType = "arraybuffer";
  connection.onopen = () => {
    try {
      connection.send(JSON.stringify({ type: "hello", ...hello }));
    } catch (e) {
      // ignore
    }
    report({ status: "streaming", wsConnected: true, title: hello.title, url: hello.url, error: null });
  };
  connection.onmessage = (event) => {
    if (connection !== ws || typeof event.data !== "string") return;
    try {
      const msg = JSON.parse(event.data);
      if (msg?.type === "set_tts_mute") setTtsMuted(!!msg.muted);
    } catch (e) {
      // Ignore malformed control frames.
    }
  };
  connection.onclose = () => {
    if (connection !== ws) return;
    setTtsMuted(false);
    report({ status: "reconnecting", wsConnected: false, title: hello.title, url: hello.url });
    scheduleReconnect();
  };
  connection.onerror = () => {
    try {
      connection.close();
    } catch (e) {
      // ignore
    }
  };
}

function scheduleReconnect() {
  if (reconnectTimer || !stream) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWS();
  }, 2000);
}

function teardown() {
  if (captureId !== null) setTtsMuted(false);
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    try {
      ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
      ws.close();
    } catch (e) {
      // ignore
    }
    ws = null;
  }
  if (workletNode) {
    try {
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
  if (playGain) {
    try {
      playGain.disconnect();
    } catch (e) {
      // ignore
    }
    playGain = null;
  }
  if (sourceCapNode) {
    try {
      sourceCapNode.disconnect();
    } catch (e) {
      // ignore
    }
    sourceCapNode = null;
  }
  if (sourcePlayNode) {
    try {
      sourcePlayNode.disconnect();
    } catch (e) {
      // ignore
    }
    sourcePlayNode = null;
  }
  if (stream) {
    stream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch (e) {
        // ignore
      }
    });
    stream = null;
  }
  if (ctxCap) {
    try {
      ctxCap.close();
    } catch (e) {
      // ignore
    }
    ctxCap = null;
  }
  if (ctxPlay) {
    try {
      ctxPlay.close();
    } catch (e) {
      // ignore
    }
    ctxPlay = null;
  }
  captureId = null;
}
