import logging
import threading
import queue
import time
import numpy as np
import pyaudiowpatch as pyaudio

from edge_tab_capture import TabAudioServer

log = logging.getLogger("LiveTranslate.Audio")

DEVICE_CHECK_INTERVAL = 2.0  # seconds


def list_output_devices():
    """Return list of WASAPI output device names."""
    pa = pyaudio.PyAudio()
    devices = []
    wasapi_idx = None
    for i in range(pa.get_host_api_count()):
        info = pa.get_host_api_info_by_index(i)
        if "WASAPI" in info["name"]:
            wasapi_idx = info["index"]
            break
    if wasapi_idx is not None:
        for i in range(pa.get_device_count()):
            dev = pa.get_device_info_by_index(i)
            if (
                dev["hostApi"] == wasapi_idx
                and dev["maxOutputChannels"] > 0
                and not dev.get("isLoopbackDevice", False)
            ):
                devices.append(dev["name"])
    pa.terminate()
    return devices


def list_input_devices():
    """Return list of WASAPI input (microphone) device names."""
    pa = pyaudio.PyAudio()
    devices = []
    wasapi_idx = None
    for i in range(pa.get_host_api_count()):
        info = pa.get_host_api_info_by_index(i)
        if "WASAPI" in info["name"]:
            wasapi_idx = info["index"]
            break
    if wasapi_idx is not None:
        for i in range(pa.get_device_count()):
            dev = pa.get_device_info_by_index(i)
            if (
                dev["hostApi"] == wasapi_idx
                and dev["maxInputChannels"] > 0
                and not dev.get("isLoopbackDevice", False)
            ):
                devices.append(dev["name"])
    pa.terminate()
    return devices


class AudioCapture:
    """Capture system audio via WASAPI loopback using pyaudiowpatch."""

    def __init__(self, device=None, sample_rate=16000, chunk_duration=0.5):
        self.sample_rate = sample_rate
        self.chunk_duration = chunk_duration
        self.audio_queue = queue.Queue(maxsize=100)
        self._stream = None
        self._running = False
        self._device_name = device
        self._pa = pyaudio.PyAudio()
        self._read_thread = None
        self._native_channels = 2
        self._native_rate = 44100
        self._current_device_name = None
        self._loopback_disabled = False
        self._lock = threading.Lock()
        self._restart_event = threading.Event()
        # Capture source: "system" (WASAPI loopback) or "edge_tab" (Edge extension WS)
        self._audio_source = "system"
        self._tab_server = None
        self._tab_tts_muted = False
        self._tab_lock = threading.Lock()
        self._is_tts_speaking = None
        self._chunk_samples = int(sample_rate * chunk_duration)
        # Microphone input
        self._mic_device_name = None
        self._mic_stream = None
        self._mic_native_rate = 44100
        self._mic_native_channels = 1
        self._mic_restart_event = threading.Event()
        self._mic_buf = np.array([], dtype=np.float32)
        # 轻量 AGC（自动增益）：低语/轻声抬升到可识别电平，只影响 VAD/ASR
        # 目标 RMS 0.05：低语(≈0.02-0.03)能真正被放大供 anime-whisper 解码
        # （实测 raw 0.025 的极轻声/低语段需放大到 0.05 才可识别）
        self._agc_target_rms = 0.05
        self._agc_max_gain = 12.0
        self._agc_floor_rms = 0.0005  # 低于此电平视为纯静音，不放大
        self._agc_gain = 1.0

    def _get_wasapi_info(self):
        for i in range(self._pa.get_host_api_count()):
            info = self._pa.get_host_api_info_by_index(i)
            if "WASAPI" in info["name"]:
                return info
        return None

    def _get_default_output_name(self):
        wasapi_info = self._get_wasapi_info()
        if wasapi_info is None:
            return None
        default_idx = wasapi_info["defaultOutputDevice"]
        default_dev = self._pa.get_device_info_by_index(default_idx)
        return default_dev["name"]

    @staticmethod
    def _query_current_default():
        """Create a fresh PA instance to get the actual current default device."""
        pa = pyaudio.PyAudio()
        try:
            for i in range(pa.get_host_api_count()):
                info = pa.get_host_api_info_by_index(i)
                if "WASAPI" in info["name"]:
                    default_idx = info["defaultOutputDevice"]
                    dev = pa.get_device_info_by_index(default_idx)
                    return dev["name"]
        finally:
            pa.terminate()
        return None

    def _find_loopback_device(self):
        """Find WASAPI loopback device for the default output."""
        wasapi_info = self._get_wasapi_info()
        if wasapi_info is None:
            raise RuntimeError("WASAPI host API not found")

        default_output_idx = wasapi_info["defaultOutputDevice"]
        default_output = self._pa.get_device_info_by_index(default_output_idx)
        log.info(f"Default output: {default_output['name']}")

        target_name = self._device_name or default_output["name"]

        for i in range(self._pa.get_device_count()):
            dev = self._pa.get_device_info_by_index(i)
            if dev["hostApi"] == wasapi_info["index"] and dev.get(
                "isLoopbackDevice", False
            ):
                if target_name in dev["name"]:
                    return dev

        # Fallback: any loopback device
        for i in range(self._pa.get_device_count()):
            dev = self._pa.get_device_info_by_index(i)
            if dev.get("isLoopbackDevice", False):
                return dev

        raise RuntimeError("No WASAPI loopback device found")

    def _open_stream(self):
        """Open stream for current default loopback device."""
        loopback_dev = self._find_loopback_device()
        self._native_channels = loopback_dev["maxInputChannels"]
        self._native_rate = int(loopback_dev["defaultSampleRate"])
        self._current_device_name = loopback_dev["name"]

        log.info(f"Loopback device: {loopback_dev['name']}")
        log.info(
            f"Native: {self._native_rate}Hz, {self._native_channels}ch -> {self.sample_rate}Hz mono"
        )

        native_chunk = int(self._native_rate * self.chunk_duration)

        self._stream = self._pa.open(
            format=pyaudio.paFloat32,
            channels=self._native_channels,
            rate=self._native_rate,
            input=True,
            input_device_index=loopback_dev["index"],
            frames_per_buffer=native_chunk,
        )

    def _close_stream(self):
        if self._stream:
            try:
                self._stream.stop_stream()
                self._stream.close()
            except Exception:
                pass
            self._stream = None

    def _find_mic_device(self):
        """Find WASAPI input device matching _mic_device_name, or system default."""
        wasapi_info = self._get_wasapi_info()
        if wasapi_info is None:
            raise RuntimeError("WASAPI host API not found")
        if self._mic_device_name in ("__default__", "default"):
            default_idx = wasapi_info["defaultInputDevice"]
            dev = self._pa.get_device_info_by_index(default_idx)
            if dev["maxInputChannels"] > 0:
                return dev
            raise RuntimeError("Default input device has no input channels")
        for i in range(self._pa.get_device_count()):
            dev = self._pa.get_device_info_by_index(i)
            if (
                dev["hostApi"] == wasapi_info["index"]
                and dev["maxInputChannels"] > 0
                and not dev.get("isLoopbackDevice", False)
                and dev["name"] == self._mic_device_name
            ):
                return dev
        raise RuntimeError(f"Mic device not found: {self._mic_device_name}")

    def _open_mic_stream(self):
        """Open microphone input stream."""
        dev = self._find_mic_device()
        self._mic_native_channels = dev["maxInputChannels"]
        self._mic_native_rate = int(dev["defaultSampleRate"])
        native_chunk = int(self._mic_native_rate * self.chunk_duration)
        log.info(
            f"Mic device: {dev['name']} ({self._mic_native_rate}Hz, {self._mic_native_channels}ch)"
        )
        self._mic_stream = self._pa.open(
            format=pyaudio.paFloat32,
            channels=self._mic_native_channels,
            rate=self._mic_native_rate,
            input=True,
            input_device_index=dev["index"],
            frames_per_buffer=native_chunk,
        )

    def _close_mic_stream(self):
        if self._mic_stream:
            try:
                self._mic_stream.stop_stream()
                self._mic_stream.close()
            except Exception:
                pass
            self._mic_stream = None

    def set_mic_device(self, device_name):
        """Change mic device at runtime. None = disabled."""
        if device_name == self._mic_device_name:
            return
        log.info(f"Mic device changed: {self._mic_device_name} -> {device_name}")
        self._mic_device_name = device_name
        if self._running:
            self._mic_restart_event.set()

    def set_source(self, source):
        """Change capture source at runtime: 'system' (WASAPI loopback) or 'edge_tab'."""
        source = source or "system"
        if source not in ("system", "edge_tab"):
            source = "system"
        if source == self._audio_source:
            return
        log.info(f"Capture source changed: {self._audio_source} -> {source}")
        self._audio_source = source
        if self._running:
            self._restart_event.set()

    def get_tab_status(self):
        """Edge 标签页音频连接状态，供设置面板轮询显示。"""
        if self._tab_server is None:
            return None
        return self._tab_server.status()

    def set_tab_tts_mute(self, muted: bool):
        with self._tab_lock:
            if self._tab_tts_muted == muted:
                return
            self._tab_tts_muted = muted
            if self._tab_server is not None:
                self._tab_server.set_tts_mute(muted)

    def set_loopback_mute_gate(self, is_speaking_fn):
        self._is_tts_speaking = is_speaking_fn

    def _guard_loopback(self, audio):
        gate = self._is_tts_speaking
        if self._audio_source == "system" and gate is not None and gate():
            return np.zeros_like(audio)
        return audio

    def _ensure_tab_server(self):
        with self._tab_lock:
            if self._tab_server is None:
                self._tab_server = TabAudioServer(
                    sample_rate=self.sample_rate,
                    chunk_samples=self._chunk_samples,
                )
                self._tab_server.set_tts_mute(self._tab_tts_muted)
                self._tab_server.start()

    def _stop_tab_server(self):
        with self._tab_lock:
            server = self._tab_server
            self._tab_server = None
        if server is not None:
            server.stop()

    def set_device(self, device_name):
        """Change capture device at runtime. None = system default, '__disabled__' = off."""
        if device_name == self._device_name:
            return
        log.info(f"Audio device changed: {self._device_name} -> {device_name}")
        self._device_name = device_name
        self._loopback_disabled = device_name == "__disabled__"
        if self._running:
            self._restart_event.set()

    def _resample_to_mono(self, data, native_channels, native_rate):
        """Convert raw bytes to mono float32 at self.sample_rate."""
        audio = np.frombuffer(data, dtype=np.float32)
        if native_channels > 1:
            audio = audio.reshape(-1, native_channels).mean(axis=1)
        if native_rate != self.sample_rate:
            ratio = self.sample_rate / native_rate
            n_out = int(len(audio) * ratio)
            indices = np.arange(n_out) / ratio
            indices = np.clip(indices, 0, len(audio) - 1)
            idx_floor = indices.astype(np.int64)
            idx_ceil = np.minimum(idx_floor + 1, len(audio) - 1)
            frac = (indices - idx_floor).astype(np.float32)
            audio = audio[idx_floor] * (1 - frac) + audio[idx_ceil] * frac
        return audio

    def _restart_stream(self):
        """Restart stream with new default device (or switch capture source)."""
        with self._lock:
            self._close_stream()
            self._pa.terminate()
            self._pa = pyaudio.PyAudio()
            if self._audio_source == "edge_tab":
                self._ensure_tab_server()
                log.info("Capture source: edge_tab (loopback closed)")
            elif not self._loopback_disabled:
                self._stop_tab_server()
                self._open_stream()
            else:
                self._stop_tab_server()
                log.info("Loopback disabled (mic-only mode)")
            # Re-open mic if active
            if self._mic_device_name:
                self._close_mic_stream()
                try:
                    self._open_mic_stream()
                except Exception as e:
                    log.warning(f"Failed to re-open mic after restart: {e}")

    def _read_loop(self):
        """Synchronous read loop in a background thread."""
        last_device_check = time.monotonic()

        while self._running:
            # Handle pending loopback restart request
            if self._restart_event.is_set():
                self._restart_event.clear()
                try:
                    self._restart_stream()
                    while not self.audio_queue.empty():
                        try:
                            self.audio_queue.get_nowait()
                        except queue.Empty:
                            break
                    log.info(f"Audio capture restarted on: {self._current_device_name}")
                except Exception as e:
                    log.error(f"Restart after device change failed: {e}")
                    time.sleep(0.5)
                continue

            # Handle mic device change
            if self._mic_restart_event.is_set():
                self._mic_restart_event.clear()
                self._close_mic_stream()
                self._mic_buf = np.array([], dtype=np.float32)
                if self._mic_device_name:
                    try:
                        self._open_mic_stream()
                        log.info(f"Mic stream opened: {self._mic_device_name}")
                    except Exception as e:
                        log.error(f"Failed to open mic: {e}")
                else:
                    log.info("Mic disabled")

            # Auto-switch only when using system default (not in tab mode)
            now = time.monotonic()
            if now - last_device_check > DEVICE_CHECK_INTERVAL:
                last_device_check = now
                if self._device_name is None and self._audio_source != "edge_tab":
                    try:
                        current_default = self._query_current_default()
                        if (
                            current_default
                            and self._current_device_name
                            and current_default not in self._current_device_name
                        ):
                            log.info(
                                f"System default output changed: "
                                f"{self._current_device_name} -> {current_default}"
                            )
                            log.info("Restarting audio capture for new device...")
                            self._restart_stream()
                            log.info(
                                f"Audio capture restarted on: {self._current_device_name}"
                            )
                    except Exception as e:
                        log.warning(f"Device check error: {e}")

            # Read loopback chunk, Edge tab chunk, or generate silence for mic-only mode
            loopback_audio = None
            if self._audio_source == "edge_tab":
                chunk = None
                if self._tab_server is not None:
                    chunk = self._tab_server.get_chunk(timeout=self.chunk_duration)
                    if chunk is None and self._tab_server.connected:
                        # 连接中但队列短暂为空（扩展/网络抖动）：
                        # 等待回补，绝不把静音缝进语音中间——否则 VAD 会把
                        # 正在说的话腰斩成静音、ASR 听错字。0.6s 足够吸收
                        # 真实世界的一次性抖动（扩展侧 AudioWorklet 持续推流）。
                        chunk = self._tab_server.get_chunk(timeout=0.6)
                if chunk is None:
                    # 未连接/长断流（>0.6s）：补静音，保证 VAD 能正常收尾、ASR 不悬挂
                    time.sleep(self.chunk_duration)
                    chunk = np.zeros(self._chunk_samples, dtype=np.float32)
                loopback_audio = chunk
            elif self._loopback_disabled:
                time.sleep(self.chunk_duration)
                n_samples = int(self.sample_rate * self.chunk_duration)
                loopback_audio = np.zeros(n_samples, dtype=np.float32)
            else:
                native_chunk = int(self._native_rate * self.chunk_duration)
                try:
                    data = None
                    with self._lock:
                        if not self._stream:
                            time.sleep(0.005)
                            continue
                        if self._stream.get_read_available() >= native_chunk:
                            data = self._stream.read(
                                native_chunk, exception_on_overflow=False
                            )
                    if data is not None:
                        loopback_audio = self._resample_to_mono(
                            data, self._native_channels, self._native_rate
                        )
                except Exception as e:
                    if self._restart_event.is_set():
                        continue
                    log.warning(f"Read error (device may have changed): {e}")
                    try:
                        time.sleep(0.5)
                        self._restart_stream()
                        log.info("Stream restarted after read error")
                    except Exception as re:
                        log.error(f"Restart failed: {re}")
                        time.sleep(1)
                    continue

            # Drain all available mic data into buffer
            if self._mic_stream:
                try:
                    avail = self._mic_stream.get_read_available()
                    if avail > 0:
                        mic_data = self._mic_stream.read(
                            avail, exception_on_overflow=False
                        )
                        mic_16k = self._resample_to_mono(
                            mic_data, self._mic_native_channels, self._mic_native_rate
                        )
                        self._mic_buf = np.concatenate([self._mic_buf, mic_16k])
                except Exception as e:
                    log.warning(f"Mic read error: {e}")

            if loopback_audio is None:
                time.sleep(0.005)
                continue

            # Mix: take matching length from mic buffer
            audio = loopback_audio = self._guard_loopback(loopback_audio)
            mic_rms = None
            if len(self._mic_buf) > 0:
                n = len(loopback_audio)
                if len(self._mic_buf) >= n:
                    mic_chunk = self._mic_buf[:n]
                    self._mic_buf = self._mic_buf[n:]
                else:
                    mic_chunk = np.zeros(n, dtype=np.float32)
                    mic_chunk[: len(self._mic_buf)] = self._mic_buf
                    self._mic_buf = np.array([], dtype=np.float32)
                mic_rms = float(np.sqrt(np.mean(mic_chunk**2)))
                audio = loopback_audio + mic_chunk

            # 轻量 AGC：把低语/轻声抬升到可识别电平（只影响 VAD/ASR，
            # 不影响扩展回放与用户听到的声音）。低语是 ASMR 常态，
            # 不抬升会整句低于 silero 门限导致"识别不到"。
            audio = self._apply_agc(audio)

            try:
                self.audio_queue.put_nowait((audio, mic_rms))
            except queue.Full:
                self.audio_queue.get_nowait()
                self.audio_queue.put_nowait((audio, mic_rms))
                # 可观测性：丢块原本完全静默，音频空洞无法用日志排除
                self._stats_dropped_chunks = getattr(self, "_stats_dropped_chunks", 0) + 1
                if self._stats_dropped_chunks % 50 == 1:
                    log.warning(
                        f"Audio queue full (maxsize={self.audio_queue.maxsize}), "
                        f"dropped oldest chunk; total dropped={self._stats_dropped_chunks}"
                    )

    def _apply_agc(self, audio: np.ndarray) -> np.ndarray:
        """轻量自动增益：对低电平语音（低语/耳语）做平滑抬升。

        - 目标 RMS 0.02（约 -34 dBFS），最大增益 8x；
        - 低于 _agc_floor_rms 视为纯静音，不放大（避免噪声泵动）；
        - 增益按块平滑（快起音、慢释放），避免"呼吸泵动"听感伪影
          （本路径只进 VAD/ASR，不影响扩展回放）。
        """
        try:
            rms = float(np.sqrt(np.mean(audio**2)))
        except Exception:
            return audio
        if rms < self._agc_floor_rms:
            # 纯静音：缓慢回落到 1.0，不放大
            self._agc_gain += (1.0 - self._agc_gain) * 0.05
            return audio
        if rms < self._agc_target_rms:
            target_gain = min(self._agc_max_gain, self._agc_target_rms / max(rms, 1e-6))
            # 快起音（0.4）慢释放（0.05）
            alpha = 0.4 if target_gain >= self._agc_gain else 0.05
            self._agc_gain += (target_gain - self._agc_gain) * alpha
            return audio * self._agc_gain
        # 电平足够：快速回落
        self._agc_gain += (1.0 - self._agc_gain) * 0.4
        return audio

    def start(self):
        self._loopback_disabled = self._device_name == "__disabled__"
        if self._audio_source == "edge_tab":
            self._ensure_tab_server()
            log.info("Capture source: edge_tab")
        elif not self._loopback_disabled:
            self._open_stream()
        else:
            log.info("Loopback disabled (mic-only mode)")
        if self._mic_device_name:
            try:
                self._open_mic_stream()
            except Exception as e:
                log.warning(f"Failed to open mic on start: {e}")
        self._running = True
        self._read_thread = threading.Thread(target=self._read_loop, daemon=True)
        self._read_thread.start()
        log.info("Audio capture started")

    def stop(self):
        self._running = False
        if self._read_thread:
            self._read_thread.join(timeout=3)
        self._close_stream()
        self._close_mic_stream()
        self._stop_tab_server()
        log.info("Audio capture stopped")

    def get_audio(self, timeout=1.0):
        try:
            return self.audio_queue.get(timeout=timeout)
        except queue.Empty:
            return None

    def __del__(self):
        if self._pa:
            self._pa.terminate()
