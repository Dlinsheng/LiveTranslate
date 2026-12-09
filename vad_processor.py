import logging
import collections
import os
import threading

import numpy as np
import torch

torch.set_num_threads(1)

log = logging.getLogger("LiveTranslate.VAD")


class VADProcessor:
    """Voice Activity Detection with multiple modes."""

    def __init__(
        self,
        sample_rate=16000,
        threshold=0.50,
        min_speech_duration=1.0,
        max_speech_duration=15.0,
        chunk_duration=0.032,
    ):
        self.sample_rate = sample_rate
        self.threshold = threshold
        self.energy_threshold = 0.02
        self.min_speech_samples = int(min_speech_duration * sample_rate)
        self.max_speech_samples = int(max_speech_duration * sample_rate)
        self._chunk_duration = chunk_duration
        self.mode = "silero"  # "silero", "energy", "disabled", "whisper-onnx"

        # Silero v5 ships its model inside the `silero-vad` PyPI package, so load
        # it from there (zero network). Only fall back to the torch.hub cache
        # (pinned branch -> offline when already cached) if the package is
        # missing, since torch.hub otherwise probes/downloads from GitHub.
        try:
            from silero_vad import load_silero_vad
        except ImportError:
            self._model, _ = torch.hub.load(
                repo_or_dir="snakers4/silero-vad:master",
                model="silero_vad",
                trust_repo=True,
            )
        else:
            self._model = load_silero_vad()
        self._model.eval()

        self._speech_buffer = []
        self._confidence_history = []  # per-chunk confidence, synced with _speech_buffer
        self._speech_samples = 0
        self._is_speaking = False
        self._silence_counter = 0
        self._was_trimmed = False  # True after trim_front (interim ASR active)

        # Pre-speech ring buffer: capture onset consonants before VAD triggers
        self._pre_speech_chunks = 3  # ~96ms at 32ms/chunk
        self._pre_buffer = collections.deque(maxlen=self._pre_speech_chunks)

        # Silence timing
        self._silence_mode = "auto"  # "auto" or "fixed"
        self._fixed_silence_dur = 0.8
        self._silence_limit = self._seconds_to_chunks(0.8)

        # Progressive silence: shorter threshold when buffer is long
        self._progressive_tiers = [
            # (buffer_seconds, silence_multiplier)
            (3.0, 1.0),  # < 3s: use full silence_limit
            (6.0, 0.5),  # 3-6s: use half silence_limit
            (10.0, 0.25),  # 6-10s: use quarter silence_limit
        ]

        # Adaptive silence tracking: recent pause durations (seconds)
        # 上限收紧到 1.2s：避免长停顿把收尾判定拖太久，字幕才跟得上
        self._pause_history = collections.deque(maxlen=50)
        self._adaptive_min = 0.60   # 原 0.25：0.25s 会把阈值压到 8 chunk(0.26s)，越念越碎
        self._adaptive_max = 1.2

        # 切句硬下限：任何模式 / 任何渐进档都不许比它更早切。
        # 逐字念台词（お・ち・ん・ぽ・さ・ま）的实测字间停顿是 0.35~0.73s，
        # 0.72s 刚好能跨过去，不会在词中间腰斩。
        self._min_split_seconds = 0.72
        self._min_split_chunks = self._seconds_to_chunks(self._min_split_seconds)

        # whisper-onnx (Whisper-Vad-EncDec-ASMR) —— 参数与 silero 完全分开：
        # 那是另一个模型的 sigmoid 头，概率尺度不同，共用阈值会互相糟蹋。
        # 实测（长音频 1428s）：
        #   语音块 0.97~0.99；但 WhisperFeatureExtractor 是**全局归一化**，
        #   纯数字静音块（rms≈1e-4）仍被推到 0.4~0.85 —— 阈值 0.5 下静音块
        #   有 46% 被误判成语音（4524 块 = 144.8s）。单靠概率分不开，
        #   所以叠一个能量下限门限：rms 低于门限的块概率直接压成 0。
        # 门限取 0.002 的依据（audio_capture 的 AGC 语义）：AGC 对 rms<0.0005 的块
        #   **原样透传、不乘增益**，对 0.0005~0.05 的块抬到目标 0.05（实测中位
        #   低语 0.0105 / 内容 0.0798）。0.002 = 在「AGC 认定的纯静音上限」之上
        #   4 倍、在「AGC 抬升后的内容电平」之下 3 倍以上 —— 既 100% 吃掉数字静音
        #   的幽灵语音（实测 4524 块 → 0），又绝不碰 AGC 有意抬起来的低语。
        #   该值可经 update_settings("whisper_vad_energy_gate") 调整（高噪声环境调高）。
        self.whisper_vad_threshold = 0.5
        self.whisper_vad_energy_gate = 0.002  # rms 门限，低于此值一律判静音
        self.whisper_vad_batch = 30  # 32ms 块/批 = 960ms 一次 ONNX
        self.whisper_vad_threads = 4  # ONNX intra/inter-op 线程数
        self.whisper_vad_model_path = None  # 可选的显式模型路径覆盖
        self._onnx = None  # 懒加载的 WhisperOnnxVad
        # Serialises backend construction: the capture thread and the settings
        # thread can both reach _ensure_onnx() at the same instant.
        self._onnx_lock = threading.Lock()
        self._replaying = False  # 防止回放中嵌套回放（会乱序）
        self._pending_segments = collections.deque()  # 回放产生的待交付段

        # Exposed for monitor
        self.last_confidence = 0.0

    def _seconds_to_chunks(self, seconds: float) -> int:
        return max(1, round(seconds / self._chunk_duration))

    def _update_adaptive_limit(self):
        if len(self._pause_history) < 3:
            return
        pauses = sorted(self._pause_history)
        # P75 of recent pauses × 1.2
        idx = int(len(pauses) * 0.75)
        p75 = pauses[min(idx, len(pauses) - 1)]
        target = max(self._adaptive_min, min(self._adaptive_max, p75 * 1.2))
        new_limit = self._seconds_to_chunks(target)
        # 棘轮保护：样本集恒为「短于当前阈值的停顿」，P75*1.2 永远小于现值，
        # 单向下滑到 _adaptive_min —— 必须钳到硬下限。
        new_limit = max(new_limit, self._min_split_chunks)
        if new_limit != self._silence_limit:
            log.info(
                f"Adaptive silence: {target:.2f}s ({new_limit} chunks), P75={p75:.2f}s"
            )
            self._silence_limit = new_limit

    def update_settings(self, settings: dict):
        if "vad_mode" in settings:
            new_mode = settings["vad_mode"]
            if new_mode == "whisper-onnx" and self.mode != "whisper-onnx":
                # 先加载、再切模式。若先把 mode 设成 whisper-onnx，采集线程
                # 下一次 process_chunk 就会自己去 _ensure_onnx()，于是两个线程
                # 同时首次导入 transformers —— 先到的那个读到的是半初始化的
                # 包对象，from transformers import ... 会抛 ImportError（真机上
                # 实测出现过）。加载放在设置线程里做，是因为首次构造要 import
                # transformers/onnxruntime 并读 119MB 模型，放采集线程里会卡住
                # 一整条管线。加载失败则留在原模式。
                if self._ensure_onnx() is not None:
                    self.mode = new_mode
                else:
                    log.error(
                        "whisper-onnx unavailable; keeping VAD mode=%s", self.mode
                    )
            elif new_mode != "whisper-onnx" and self.mode == "whisper-onnx":
                # 切走时把后端已排队的块回放干净（否则这批音频永远丢了），
                # 产生的段落先存起来，由后续 process_chunk 依次交出。
                for segment in self._drain_onnx():
                    self._pending_segments.append(segment)
                self.mode = new_mode
            else:
                self.mode = new_mode
        if "vad_threshold" in settings:
            self.threshold = settings["vad_threshold"]
        if "whisper_vad_threshold" in settings:
            self.whisper_vad_threshold = float(settings["whisper_vad_threshold"])
        if "whisper_vad_batch" in settings:
            batch = max(1, int(settings["whisper_vad_batch"]))
            self.whisper_vad_batch = batch
            if self._onnx is not None:
                # 只重建缓冲，不重建 session；已攒的块保留，不丢音频。
                self._onnx.set_batch_chunks(batch)
        if "whisper_vad_energy_gate" in settings:
            self.whisper_vad_energy_gate = float(settings["whisper_vad_energy_gate"])
        if "whisper_vad_threads" in settings:
            threads = max(1, int(settings["whisper_vad_threads"]))
            if threads != self.whisper_vad_threads:
                self.whisper_vad_threads = threads
                log.info("whisper_vad_threads changed; applies after backend reload")
        if "whisper_vad_model_path" in settings:
            self.whisper_vad_model_path = settings["whisper_vad_model_path"] or None
        if "energy_threshold" in settings:
            self.energy_threshold = settings["energy_threshold"]
        if "min_speech_duration" in settings:
            self.min_speech_samples = int(
                settings["min_speech_duration"] * self.sample_rate
            )
        if "max_speech_duration" in settings:
            self.max_speech_samples = int(
                settings["max_speech_duration"] * self.sample_rate
            )
        if "silence_mode" in settings:
            self._silence_mode = settings["silence_mode"]
        if "silence_duration" in settings:
            self._fixed_silence_dur = settings["silence_duration"]
            if self._silence_mode == "fixed":
                self._silence_limit = self._seconds_to_chunks(self._fixed_silence_dur)
        log.info(
            f"VAD settings updated: mode={self.mode}, threshold={self.threshold}, "
            f"silence={self._silence_mode} "
            f"({self._silence_limit} chunks = {self._silence_limit * self._chunk_duration:.2f}s)"
            + (
                f", whisper-onnx: threshold={self.whisper_vad_threshold}, "
                f"gate={self.whisper_vad_energy_gate}, batch={self.whisper_vad_batch}"
                if self.mode == "whisper-onnx"
                else ""
            )
        )

    def _silero_confidence(self, audio_chunk: np.ndarray) -> float:
        window_size = 512 if self.sample_rate == 16000 else 256
        chunk = audio_chunk[:window_size]
        if len(chunk) < window_size:
            chunk = np.pad(chunk, (0, window_size - len(chunk)))
        with torch.inference_mode():
            tensor = torch.from_numpy(chunk).float()
            return float(self._model(tensor, self.sample_rate).item())

    def _energy_confidence(self, audio_chunk: np.ndarray) -> float:
        rms = float(np.sqrt(np.mean(audio_chunk**2)))
        return min(1.0, rms / (self.energy_threshold * 2))

    def _get_confidence(self, audio_chunk: np.ndarray) -> float:
        if self.mode == "silero":
            return self._silero_confidence(audio_chunk)
        elif self.mode == "energy":
            return self._energy_confidence(audio_chunk)
        else:  # disabled
            return 1.0

    def _get_effective_silence_limit(self) -> int:
        """Progressive silence: accept shorter pauses as split points when buffer is long.

        固定档（fixed）下用户的 silence_duration 就是权威值，不允许被渐进系数压缩
        （旧实现无条件乘系数：0.8s 在 buffer>6s 时会被压到 0.19s）。
        任何模式下都不得低于 _min_split_chunks（默认 0.70s）。
        """
        if self._silence_mode == "fixed":
            return max(1, self._silence_limit, self._min_split_chunks)
        buf_seconds = self._speech_samples / self.sample_rate
        multiplier = 1.0
        for tier_sec, tier_mult in self._progressive_tiers:
            if buf_seconds < tier_sec:
                break
            multiplier = tier_mult
        effective = max(1, round(self._silence_limit * multiplier))
        return max(effective, self._min_split_chunks)

    def _effective_threshold(self, source=None) -> float:
        """按「置信度是谁产出的」选阈值，而不是按当前的 self.mode。

        whisper-onnx 的概率来自另一个模型的 sigmoid 头，与 silero 不同尺度；
        回放 onnx 批次时用户可能已经切走模式，所以必须按 source 取。
        """
        if source is None:
            source = self.mode
        if source == "whisper-onnx":
            return self.whisper_vad_threshold
        if source == "silero":
            return self.threshold
        return 0.5

    def process_chunk(self, audio_chunk: np.ndarray):
        """契约不变：每次调用都会消耗掉传进来的这一块音频。"""
        if self.mode == "whisper-onnx":
            # push 必须排在最前：pending 里那些段虽然比这块更早，但绝不能
            # 因为要交付它们而把这一块丢掉。
            segment = self._process_chunk_onnx(audio_chunk)
        else:
            confidence = self._get_confidence(audio_chunk)
            self.last_confidence = confidence
            segment = self._process_one(audio_chunk, confidence)
        if self._pending_segments:
            if segment is None:
                return self._pending_segments.popleft()
            # 遗留段更早 -> 先交出去；新段排到队尾，时间顺序不乱
            self._pending_segments.append(segment)
            return self._pending_segments.popleft()
        return segment

    def _process_chunk_onnx(self, audio_chunk: np.ndarray):
        backend = self._ensure_onnx()
        if backend is None:
            # 后端起不来（_ensure_onnx 已报错并回落 silero）
            confidence = self._get_confidence(audio_chunk)
            self.last_confidence = confidence
            return self._process_one(audio_chunk, confidence)
        ready = backend.push(audio_chunk)
        if ready is None:
            return None
        segments = self._replay_onnx(ready)
        if not segments:
            return None
        for extra in segments[1:]:
            self._pending_segments.append(extra)
        return segments[0]

    def _replay_onnx(self, ready, source="whisper-onnx"):
        """把一个已完成批 (chunks, confs) 逐块喂进既有决策逻辑。

        返回本次产生的所有 segment（按时间顺序）。主线程只做轻量工作。
        """
        chunks, confidences = ready
        segments = []
        self._replaying = True
        try:
            for chunk, confidence in zip(chunks, confidences):
                if self.whisper_vad_energy_gate > 0.0:
                    # 能量下限门限：把「纯静音但概率偏高」的块压成 0
                    rms = float(np.sqrt(np.mean(chunk**2)))
                    if rms < self.whisper_vad_energy_gate:
                        confidence = 0.0
                self.last_confidence = confidence
                segment = self._process_one(chunk, confidence, source=source)
                if segment is not None:
                    segments.append(segment)
        finally:
            self._replaying = False
        return segments

    def _process_one(self, audio_chunk: np.ndarray, confidence: float, source=None):
        """单块决策逻辑（所有模式共用，含 whisper-onnx 回放）。

        source 是「置信度产出者」；缺省取 self.mode，因此 silero / energy /
        disabled 三条既有路径的行为与改动前完全一致。
        """
        if source is None:
            source = self.mode
        effective_threshold = self._effective_threshold(source)
        # 只有 silero 走「能量辅助」补偿；onnx 的概率在语音上本就接近 1，
        # 再减半阈值只会把噪声放进来（静音块的高概率由能量门限兜）。
        if source == "silero":
            # 能量辅助：块内有实际内容（AGC 后非静音 rms>=0.02）时，
            # 有效阈值再降一半——兜住 silero 对低语/气声/口唇音
            # 置信度天然偏低（0.03~0.13）但内容确实存在的情况。
            # 纯静音不降阈值，避免把噪声当语音。
            rms = float(np.sqrt(np.mean(audio_chunk**2)))
            if rms >= 0.02:
                effective_threshold = self.threshold * 0.5
        eff_silence_limit = self._get_effective_silence_limit()

        if confidence >= effective_threshold:
            # Record pause duration for adaptive mode
            if self._is_speaking and self._silence_counter > 0:
                pause_dur = self._silence_counter * self._chunk_duration
                if pause_dur >= 0.1:
                    self._pause_history.append(pause_dur)
                    if self._silence_mode == "auto":
                        self._update_adaptive_limit()

            if not self._is_speaking:
                # Speech onset: prepend pre-speech buffer to capture leading consonants
                # Use threshold as confidence so these chunks don't create false valleys
                for pre_chunk in self._pre_buffer:
                    self._speech_buffer.append(pre_chunk)
                    self._confidence_history.append(effective_threshold)
                    self._speech_samples += len(pre_chunk)
                self._pre_buffer.clear()

            self._is_speaking = True
            self._silence_counter = 0
            self._speech_buffer.append(audio_chunk)
            self._confidence_history.append(confidence)
            self._speech_samples += len(audio_chunk)
        elif self._is_speaking:
            self._silence_counter += 1
            self._speech_buffer.append(audio_chunk)
            self._confidence_history.append(confidence)
            self._speech_samples += len(audio_chunk)
        else:
            # Not speaking: feed pre-speech ring buffer
            self._pre_buffer.append(audio_chunk)

        # Force segment if max duration reached — backtrack to find best split point
        if self._speech_samples >= self.max_speech_samples:
            return self._split_at_best_pause(source)

        # End segment after enough silence (progressive threshold)
        if self._is_speaking and self._silence_counter >= eff_silence_limit:
            if self._speech_samples >= self.min_speech_samples:
                return self._flush_segment(source)
            elif self._was_trimmed:
                # Interim ASR trimmed the buffer; return remainder instead of dropping
                log.debug(
                    f"Short segment after trim ({self._speech_samples / self.sample_rate:.1f}s), "
                    f"force flushing for interim final"
                )
                return self.force_flush(source)
            else:
                # Too short — keep buffer, merge with next speech onset
                log.debug(
                    f"Short segment {self._speech_samples / self.sample_rate:.1f}s "
                    f"< min {self.min_speech_samples / self.sample_rate:.1f}s, "
                    f"keeping for merge"
                )
                self._is_speaking = False
                self._silence_counter = 0
                return None

        return None

    def _find_best_split_index(self, source=None) -> int:
        """Find the best chunk index to split at using smoothed confidence.
        A sliding window average reduces single-chunk noise, then we find
        the center of the lowest valley. Works even when the speaker never
        fully pauses (e.g. fast commentary).
        Returns -1 if no usable split point found."""
        n = len(self._confidence_history)
        if n < 4:
            return -1

        # Smooth confidence with a sliding window (~160ms = 5 chunks at 32ms)
        smooth_win = min(5, n // 2)
        smoothed = []
        for i in range(n):
            lo = max(0, i - smooth_win // 2)
            hi = min(n, i + smooth_win // 2 + 1)
            smoothed.append(sum(self._confidence_history[lo:hi]) / (hi - lo))

        # Search in the latter 70% of the buffer (avoid splitting too early)
        search_start = max(1, n * 3 // 10)

        # Find global minimum in smoothed curve
        min_val = float("inf")
        min_idx = -1
        for i in range(search_start, n):
            if smoothed[i] <= min_val:
                min_val = smoothed[i]
                min_idx = i

        if min_idx <= 0:
            return -1

        # Check if this is a meaningful dip
        avg_conf = sum(smoothed[search_start:]) / max(1, n - search_start)
        dip_ratio = min_val / max(avg_conf, 1e-6)

        effective_threshold = self._effective_threshold(source)
        if min_val < effective_threshold or dip_ratio < 0.8:
            log.debug(
                f"Split point at chunk {min_idx}/{n}: "
                f"smoothed={min_val:.3f}, avg={avg_conf:.3f}, dip_ratio={dip_ratio:.2f}"
            )
            return min_idx

        # Fallback: any point below average is better than hard cut
        if min_val < avg_conf:
            log.debug(
                f"Split point (fallback) at chunk {min_idx}/{n}: "
                f"smoothed={min_val:.3f}, avg={avg_conf:.3f}"
            )
            return min_idx

        return -1

    def _split_at_best_pause(self, source=None):
        """When hitting max duration, backtrack to find the best pause point.
        Flushes the first part and keeps the remainder for continued accumulation."""
        if not self._speech_buffer:
            return None

        split_idx = self._find_best_split_index(source)

        if split_idx <= 0:
            # No good split point — hard flush everything
            log.info(
                f"Max duration reached, no good split point, "
                f"hard flush {self._speech_samples / self.sample_rate:.1f}s"
            )
            return self._flush_segment(source)

        # Split: emit first part, keep remainder
        first_bufs = self._speech_buffer[:split_idx]
        remain_bufs = self._speech_buffer[split_idx:]
        remain_confs = self._confidence_history[split_idx:]

        first_samples = sum(len(b) for b in first_bufs)
        remain_samples = sum(len(b) for b in remain_bufs)

        log.info(
            f"Max duration split at {first_samples / self.sample_rate:.1f}s, "
            f"keeping {remain_samples / self.sample_rate:.1f}s remainder"
        )

        segment = np.concatenate(first_bufs)

        # Keep remainder in buffer for next segment
        self._speech_buffer = remain_bufs
        self._confidence_history = remain_confs
        self._speech_samples = remain_samples
        self._is_speaking = True
        self._silence_counter = 0

        return segment

    def _flush_segment(self, source=None):
        if not self._speech_buffer:
            return None
        if source is None:
            source = self.mode
        # Speech density check: discard segments where most chunks are below threshold
        # 阈值放低到 0.10：低语/气声段里通常只有部分窗口过阈值，0.25 会把
        # 整句低语丢弃（"低语识别不到"的直接原因）
        if len(self._confidence_history) >= 4:
            # 密度判定与 process_chunk 保持一致的能量辅助有效阈值
            if source == "silero":
                seg = np.concatenate(self._speech_buffer)
                seg_rms = float(np.sqrt(np.mean(seg**2)))
                effective_threshold = (
                    self.threshold * 0.5 if seg_rms >= 0.02 else self.threshold
                )
            else:
                effective_threshold = self._effective_threshold(source)
            voiced = sum(
                1 for c in self._confidence_history if c >= effective_threshold
            )
            density = voiced / len(self._confidence_history)
            if density < 0.10:
                dur = self._speech_samples / self.sample_rate
                log.debug(
                    f"Low speech density {density:.0%} ({voiced}/{len(self._confidence_history)}), "
                    f"discarding {dur:.1f}s segment"
                )
                self._reset()
                return None
        segment = np.concatenate(self._speech_buffer)
        self._reset()
        return segment

    def _reset(self):
        self._speech_buffer = []
        self._confidence_history = []
        self._speech_samples = 0
        self._is_speaking = False
        self._silence_counter = 0
        self._was_trimmed = False
        # 会话级重置：main.py 在切音频设备 / 切麦克风 / 切 ASR 引擎时会**直接**
        # 调用本方法（绕过 update_settings），此时必须把 ONNX 后端里排队的旧音频
        # 和遗留段一并丢弃，否则它们会在切换后以「幽灵批 / 幽灵段」的形式回放。
        # 决策逻辑内部（_flush_segment / force_flush）也会调用 _reset()，那种调用
        # 发生在回放途中（_replaying=True）——绝不能清后端，否则会把正在攒的批
        # 连同其后已提交的音频整段丢掉。
        if not self._replaying:
            self._pending_segments.clear()
            if self._onnx is not None:
                self._onnx.reset()

    def peek_buffer(self):
        """Read current speech buffer without flushing. Returns (audio, duration) or None."""
        if not self._speech_buffer or not self._is_speaking:
            return None
        audio = np.concatenate(self._speech_buffer)
        duration = self._speech_samples / self.sample_rate
        return audio, duration

    def trim_front(self, n_samples: int):
        """Remove first n_samples from the speech buffer."""
        if n_samples <= 0:
            return
        removed = 0
        while self._speech_buffer and removed < n_samples:
            chunk = self._speech_buffer[0]
            if removed + len(chunk) <= n_samples:
                self._speech_buffer.pop(0)
                self._confidence_history.pop(0)
                removed += len(chunk)
            else:
                # Partial trim of first chunk
                keep = removed + len(chunk) - n_samples
                self._speech_buffer[0] = chunk[-keep:]
                removed = n_samples
        self._speech_samples = sum(len(b) for b in self._speech_buffer)
        self._was_trimmed = True
        log.debug(f"trim_front: removed {removed} samples, remaining {self._speech_samples / self.sample_rate:.2f}s")

    def force_flush(self, source=None):
        """Flush buffer regardless of min_speech_samples."""
        if source is None:
            source = self.mode
        # 先把遗留段收上来（它们比本次 drain 出来的更早），免得 _reset() 里的
        # 「会话级清理」把它们一起抹掉。
        deferred = list(self._pending_segments)
        self._pending_segments.clear()
        deferred += self._drain_onnx()
        if not self._speech_buffer:
            return self._combine_flush(deferred, None)
        segment = np.concatenate(self._speech_buffer)
        self._reset()
        return self._combine_flush(deferred, segment)

    def flush(self, source=None):
        if source is None:
            source = self.mode
        # 先把遗留段收上来（比本次 drain 出来的更早），再把 onnx 后端里残余的
        # 块同步跑完（不足一批的也算），否则停止/切引擎时最后那 <1 批音频会永远
        # 留在缓冲里。
        deferred = list(self._pending_segments)
        self._pending_segments.clear()
        deferred += self._drain_onnx()
        if self._speech_samples >= self.min_speech_samples:
            return self._combine_flush(deferred, self._flush_segment(source))
        self._reset()
        return self._combine_flush(deferred, None)

    @staticmethod
    def _combine_flush(deferred, final):
        """把「onnx 残余音频切出的段」与「缓冲收尾段」合成一次交付。

        纯 silero/energy/disabled 路径下 deferred 恒为空，返回值与原逻辑一致。
        """
        parts = [p for p in list(deferred) + [final] if p is not None and len(p)]
        if not parts:
            return None
        if len(parts) == 1:
            return parts[0]
        # 这些段在时间上连续，拼成一次交付给 ASR，不丢音频。
        return np.concatenate(parts)

    # ---------------- whisper-onnx 后端 ----------------

    def _ensure_onnx(self):
        """懒加载 WhisperOnnxVad；失败时回落 silero，绝不把异常抛进采集线程。

        持锁 + 双检：采集线程与设置线程可能同时走到这里，而 transformers 的
        首次导入不是线程安全的（另一线程会读到半初始化的包对象，于是
        from transformers import ... 抛 ImportError）。
        """
        if self._onnx is not None:
            return self._onnx
        with self._onnx_lock:
            if self._onnx is not None:
                return self._onnx
            return self._load_onnx()

    def _load_onnx(self):
        """真正的加载体；调用方必须已持有 self._onnx_lock。"""
        try:
            from vad_whisper_onnx import WhisperOnnxVad
        except Exception:
            log.error("vad_whisper_onnx backend unavailable", exc_info=True)
            self._fallback_from_onnx()
            return None
        model_path = self.whisper_vad_model_path or self._resolve_onnx_model_path()
        if not model_path:
            log.error("whisper-onnx model file not found; falling back to silero")
            self._fallback_from_onnx()
            return None
        try:
            self._onnx = WhisperOnnxVad(
                model_path,
                batch_chunks=self.whisper_vad_batch,
                num_threads=self.whisper_vad_threads,
            )
        except Exception:
            log.error(
                "whisper-onnx backend failed to load; falling back to silero",
                exc_info=True,
            )
            self._onnx = None
            self._fallback_from_onnx()
            return None
        log.info(
            f"whisper-onnx VAD ready: {os.path.basename(str(model_path))}, "
            f"batch={self.whisper_vad_batch} chunks, threads={self.whisper_vad_threads}, "
            f"threshold={self.whisper_vad_threshold}, gate={self.whisper_vad_energy_gate}"
        )
        return self._onnx

    def _fallback_from_onnx(self):
        if self.mode == "whisper-onnx":
            self.mode = "silero"

    def _resolve_onnx_model_path(self):
        """模型路径由 model_manager 提供（Lead 负责注册 get_whisper_vad_model_path）。"""
        try:
            from model_manager import get_whisper_vad_model_path
        except Exception:
            log.warning("model_manager.get_whisper_vad_model_path is unavailable")
            return None
        try:
            return get_whisper_vad_model_path()
        except Exception:
            log.error("get_whisper_vad_model_path() failed", exc_info=True)
            return None

    def _release_onnx(self):
        """释放 ONNX 后端与其后台线程（不改变 self.mode）。"""
        backend, self._onnx = self._onnx, None
        if backend is None:
            return
        try:
            backend.unload()
        except Exception:
            log.error("whisper-onnx unload failed", exc_info=True)

    def _drain_onnx(self):
        """把后端里尚未回放的块同步跑完并喂进决策缓冲，返回过程中切出的段。

        回放途中禁止再 drain（嵌套回放会打乱块顺序），此时返回空表。
        """
        if self._onnx is None or self._replaying:
            return []
        try:
            ready = self._onnx.drain()
        except Exception:
            log.error("whisper-onnx drain failed", exc_info=True)
            return []
        if ready is None:
            return []
        return self._replay_onnx(ready)
