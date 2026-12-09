"""Whisper-Vad-EncDec-ASMR（ONNX）VAD 后端。

为什么不是一个同步函数：
    导出的图**时间轴固定 30 秒**（mel 帧 3000 -> 输出 1500 帧，每 20ms 一帧），
    而采集线程每 32ms 就调用一次 process_chunk。在调用里同步跑一次 ONNX
    （4 线程 ≈450ms）会把采集线程周期性地卡住，整条管线跟不上实时。
    所以这里做「批推理 + 逐块回放 + 常驻后台线程」：

        主线程   push(chunk)：块进待推理批；若已完成队列里有批就**立刻回放**
        后台线程 窗口 = 最近 30 秒音频（不足则**左补零**，窗口尾部对齐当前批末）
                 -> 一次 ONNX -> sigmoid -> 尾部 N 帧 => 逐块置信度

    稳态（batch_chunks=30 即 960ms 音频 / 一次推理约 0.35~0.45s）后台始终领先
    一批，push 永不阻塞、无等待。代价是 VAD 决策整体延迟 ≈1 批 + 推理 ≈1.4s ——
    这是设计上的取舍，不是缺陷。

注意 WhisperFeatureExtractor 做的是**全局归一化**（log_spec.max() 参与 (x+4)/4），
窗口内容不同 -> 归一化基准不同 -> 同一段音频在不同窗口下的概率会变。模型本身如此，
不是本文件的 bug；纯数字静音仍有 0.4~0.85 的概率，故 vad_processor 侧配了一个
能量下限门限（whisper_vad_energy_gate）来兜住。
"""

from __future__ import annotations

import collections
import logging
import threading
import time
from typing import Optional

import numpy as np

log = logging.getLogger("LiveTranslate.VAD")

#: 模型来源仓库（本地快照路径由 model_manager.get_whisper_vad_model_path() 解析）
WHISPER_VAD_REPO = "TransWithAI/Whisper-Vad-EncDec-ASMR-onnx"

SAMPLE_RATE = 16000
CHUNK_DURATION = 0.032  # 采集线程每块 32ms
FRAME_DURATION = 0.02  # ONNX 输出的每帧 20ms
WINDOW_FRAMES = 3000  # 图里固定的 mel 帧数（30 秒）
WINDOW_SAMPLES = 480000  # 30 秒 @ 16kHz
_FRAMES_NUM = 8  # 8/5 = 1.6 帧/块  (0.032s / 0.02s)
_FRAMES_DEN = 5


def frames_for_chunks(batch_chunks: int) -> int:
    """覆盖 batch_chunks 个 32ms 块所需的输出帧数（向下取整，至少 1）。

    用整数运算等价于 floor(batch_chunks * 1.6)，避免浮点边界误差。
    """
    return max(1, int(batch_chunks) * _FRAMES_NUM // _FRAMES_DEN)


def _sigmoid(x: np.ndarray) -> np.ndarray:
    # 输出是 logits，必须自己 sigmoid；clip 防止极端值溢出。
    z = np.clip(x, -60.0, 60.0)
    return 1.0 / (1.0 + np.exp(-z))


class WhisperOnnxVad:
    """ONNX 批推理 VAD 后端。线程安全：push/reset/drain/unload 均可跨线程调用。"""

    def __init__(self, model_path, batch_chunks: int = 30, num_threads: int = 4):
        import onnxruntime as ort

        # Import the concrete submodule rather than the package attribute: while
        # transformers/__init__.py is still executing on another thread, a
        # package-level import reads a half-built module and raises ImportError
        # even though the name exists. Importing the submodule makes this thread
        # wait for the package import to finish instead.
        from transformers.models.whisper.feature_extraction_whisper import (
            WhisperFeatureExtractor,
        )

        self.model_path = str(model_path)
        self.batch_chunks = max(1, int(batch_chunks))

        opts = ort.SessionOptions()
        # CPU-only 导出图：线程数写死，避免和机器上其它 CPU 推理互相抢核。
        opts.intra_op_num_threads = max(1, int(num_threads))
        opts.inter_op_num_threads = max(1, int(num_threads))
        self._session = ort.InferenceSession(
            self.model_path,
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )
        self._input_name = self._session.get_inputs()[0].name
        # 不用 from_pretrained：默认参数与 openai/whisper-base 完全一致，纯离线。
        self._extractor = WhisperFeatureExtractor()

        self._cv = threading.Condition()
        self._ring = collections.deque()  # 最近若干块（窗口上下文）
        self._ring_samples = 0
        self._pending = []  # 正在攒的批
        self._queue = collections.deque()  # 已提交待推理：(generation, chunks, ring 快照)
        self._ready = collections.deque()  # 已完成待回放：(chunks, confidences)
        self._submitted = 0  # 当前代已提交未完成的作业数
        self._generation = 0  # reset 时自增，用于丢弃过期作业
        self._stopping = False
        self._thread = None

        self.stats = {
            "submitted": 0,
            "completed": 0,
            "discarded": 0,
            "infer_ms_total": 0.0,
            "last_infer_ms": 0.0,
            "max_backlog": 0,  # 提交后立刻观测到的积压（待推理队列 + 已完成队列）
        }

        self._thread = threading.Thread(
            target=self._worker, name="WhisperVadOnnx", daemon=True
        )
        self._thread.start()
        log.info(
            "WhisperOnnxVad ready: %s | batch=%d chunks (%.2fs, %d frames) | threads=%d"
            % (
                self.model_path,
                self.batch_chunks,
                self.batch_chunks * CHUNK_DURATION,
                frames_for_chunks(self.batch_chunks),
                num_threads,
            )
        )

    # ------------------------------------------------------------------ 公共 API

    def reset(self):
        """清空所有缓冲（保留 session 与后台线程）。"""
        with self._cv:
            self._generation += 1
            self._pending = []
            self._queue.clear()
            self._ready.clear()
            self._ring.clear()
            self._ring_samples = 0
            self._submitted = 0
            self._cv.notify_all()

    def set_batch_chunks(self, batch_chunks: int) -> int:
        """改批大小（不重建 session）。已攒的块原样保留，不会丢音频。"""
        with self._cv:
            self.batch_chunks = max(1, int(batch_chunks))
            if len(self._pending) >= self.batch_chunks:
                self._submit_locked()
        return self.batch_chunks

    def push(self, chunk):
        """喂一个 32ms float32 块。

        返回 (chunks, confidences)：有一批可以回放了，调用方按顺序逐块处理；
        返回 None：还没到时候。**不会阻塞**。
        """
        if self._session is None:
            return None
        chunk = np.asarray(chunk, dtype=np.float32).reshape(-1)
        if chunk.size == 0:
            return None
        with self._cv:
            self._extend_ring(chunk)
            self._pending.append(chunk)
            if len(self._pending) >= self.batch_chunks:
                self._submit_locked()
            if self._ready:
                return self._ready.popleft()
            return None

    def drain(self):
        """会话结束/停止时调用：把残余不足一批的块**同步**推理出来并返回。

        返回 (chunks, confidences)（含此刻所有仍未回放的批，按时间顺序拼接）
        或 None。会阻塞到后台线程把已提交的作业做完（通常 ≤1 次推理耗时）。
        """
        if self._session is None:
            return None
        with self._cv:
            if self._pending:
                self._submit_locked()
            while self._submitted > 0:
                self._cv.wait(0.5)
            batches = list(self._ready)
            self._ready.clear()
        if not batches:
            return None
        chunks, confs = [], []
        for batch_chunks_, batch_confs in batches:
            chunks.extend(batch_chunks_)
            confs.extend(batch_confs)
        if not chunks:
            return None
        return chunks, confs

    def unload(self):
        """停后台线程、释放 session。之后 push/drain 一律返回 None。"""
        with self._cv:
            self._stopping = True
            self._pending = []
            self._queue.clear()
            self._ready.clear()
            self._cv.notify_all()
        if self._thread is not None:
            self._thread.join(timeout=5.0)
            if self._thread.is_alive():
                log.warning("WhisperOnnxVad worker did not stop within 5s")
            self._thread = None
        self._session = None
        self._extractor = None
        with self._cv:
            self._ring.clear()
            self._ring_samples = 0
        log.info("WhisperOnnxVad unloaded")

    # ------------------------------------------------------------------ 内部

    def _extend_ring(self, chunk):
        self._ring.append(chunk)
        self._ring_samples += len(chunk)
        # 只保留「略多于一个窗口」的量，交付推理时再切尾部 WINDOW_SAMPLES。
        while (
            len(self._ring) > 1
            and self._ring_samples - len(self._ring[0]) >= WINDOW_SAMPLES
        ):
            self._ring_samples -= len(self._ring.popleft())

    def _submit_locked(self):
        chunks, self._pending = self._pending, []
        # **提交时**就冻结窗口快照：后台线程可能稍后才跑，那时环形缓冲早已前进，
        # 而窗口尾部必须对齐这一批的最后一块。
        self._queue.append((self._generation, chunks, tuple(self._ring)))
        self._submitted += 1
        self.stats["submitted"] += 1
        backlog = len(self._queue) + len(self._ready)
        if backlog > self.stats["max_backlog"]:
            self.stats["max_backlog"] = backlog
        self._cv.notify_all()

    def _worker(self):
        while True:
            with self._cv:
                while not self._queue and not self._stopping:
                    self._cv.wait()
                if self._stopping:
                    return
                generation, chunks, snapshot = self._queue.popleft()
            try:
                confidences = self._infer(chunks, snapshot)
            except Exception:
                # 后台线程绝不能死：出错就退化成「全静音」，主线程继续跑。
                log.error("whisper-onnx inference failed", exc_info=True)
                confidences = [0.0] * len(chunks)
            with self._cv:
                if generation == self._generation:
                    self._ready.append((chunks, confidences))
                    self._submitted -= 1
                else:
                    self.stats["discarded"] += 1
                self._cv.notify_all()

    def _infer(self, chunks, ring_snapshot):
        t0 = time.perf_counter()
        if ring_snapshot:
            audio = np.concatenate(ring_snapshot)
        else:
            audio = np.zeros(0, dtype=np.float32)
        if len(audio) > WINDOW_SAMPLES:
            audio = audio[-WINDOW_SAMPLES:]
        elif len(audio) < WINDOW_SAMPLES:
            # 左补零：窗口必须**尾部**对齐这一批的最后一块。
            audio = np.pad(audio, (WINDOW_SAMPLES - len(audio), 0))

        features = self._extractor(
            audio, sampling_rate=SAMPLE_RATE, return_tensors="np"
        )["input_features"]
        logits = self._session.run(
            None, {self._input_name: np.asarray(features, dtype=np.float32)}
        )[0]
        probs = _sigmoid(np.asarray(logits, dtype=np.float64).reshape(-1))

        n_frames = frames_for_chunks(len(chunks))
        n_out = probs.shape[0]
        if n_frames > n_out:
            n_frames = n_out
        offset = max(0, n_out - n_frames)
        confidences = []
        for i in range(len(chunks)):
            lo = offset + i * _FRAMES_NUM // _FRAMES_DEN
            hi = offset + (i + 1) * _FRAMES_NUM // _FRAMES_DEN
            if lo >= n_out:
                lo = n_out - 1
            if hi <= lo:
                hi = lo + 1
            if hi > n_out:
                hi = n_out
            confidences.append(float(probs[lo:hi].mean()))

        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        self.stats["completed"] += 1
        self.stats["infer_ms_total"] += elapsed_ms
        self.stats["last_infer_ms"] = elapsed_ms
        return confidences
