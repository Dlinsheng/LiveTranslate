# 验证：真实扩展行为（持续推流含静音）下，语音包络内零缝=0
# 场景按真实扩展模拟：
#   1) 0.64s 语音
#   2) 0.4s 真实静音（扩展持续推零样本 → 服务器队列不空 → VAD 正常看到停顿）
#   3) 0.35s 完全停发（模拟网络/音频线程瞬时抖动）
#   4) 0.64s 语音
# 期望：第一个有声块到最后一个有声块之间 零块=0（抖动被 0.6s 回补窗口吸收）
from pathlib import Path
import sys
import threading
import time

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_tab_capture import FakeExtension  # noqa: E402
from audio_capture import AudioCapture  # noqa: E402


def tone(seconds, freq=220.0, amp=0.2):
    sr = 16000
    n = int(sr * seconds)
    t = np.arange(n, dtype=np.float32) / sr
    return (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def main():
    cap = AudioCapture(sample_rate=16000, chunk_duration=0.032)
    cap.set_source("edge_tab")
    cap.start()
    time.sleep(0.3)
    client = FakeExtension()
    client.handshake()
    time.sleep(0.2)
    client.send_text('{"type":"hello","title":"gap","url":"about:blank","sampleRate":16000}')
    time.sleep(0.2)
    # 排空待机零块
    time.sleep(0.4)
    while cap.get_audio(timeout=0.2) is not None:
        pass

    collected = []
    stop_flag = threading.Event()

    def reader():
        while not stop_flag.is_set():
            item = cap.get_audio(timeout=0.5)
            if item is not None:
                collected.append(item[0])

    th = threading.Thread(target=reader, daemon=True)
    th.start()

    client.send_pcm(tone(0.64))          # 1) 语音
    time.sleep(0.8)
    client.send_pcm(np.zeros(6400, dtype=np.float32))  # 2) 0.4s 真实静音
    time.sleep(0.55)
    # 3) 0.35s 完全停发（真抖动）
    time.sleep(0.35)
    client.send_pcm(tone(0.64))          # 4) 语音
    time.sleep(1.4)

    client.close()
    time.sleep(0.3)
    stop_flag.set()
    cap.stop()
    th.join(2)

    if len(collected) < 20:
        print(f"FAIL: too few chunks ({len(collected)})")
        return 1

    def rms_of(a):
        return float(np.sqrt(np.mean(a ** 2)))

    speech_idx = [i for i, a in enumerate(collected) if rms_of(a) > 0.05]
    lo, hi = speech_idx[0], speech_idx[-1]
    envelope = collected[lo : hi + 1]
    # 零块必须形成"单一连续段"（= 我们故意发送的 0.4s 真实静音），
    # 若散落成多段 = 抖动导致的缝零（ASR 伤害源）
    zero_blocks = []
    cur = 0
    for a in envelope:
        if rms_of(a) < 1e-4:
            cur += 1
        else:
            if cur:
                zero_blocks.append(cur)
            cur = 0
    if cur:
        zero_blocks.append(cur)
    total_zero = sum(zero_blocks)
    rms = float(np.sqrt(np.mean(np.concatenate(envelope) ** 2)))
    print(
        f"chunks={len(collected)} envelope={len(envelope)} zero_blocks={zero_blocks} "
        f"total_zero={total_zero} rms={rms:.4f}"
    )
    assert len(zero_blocks) == 1, (
        f"FAIL: zero chunks scattered into {len(zero_blocks)} blocks (stitching artifacts): {zero_blocks}"
    )
    assert 10 <= zero_blocks[0] <= 16, f"FAIL: silence block size {zero_blocks[0]} != ~0.4s (12-13 chunks)"
    print("PASS: 语音包络内零块=单一连续段(真实静音透传)≈0.4s；0.35s 抖动被吸收，无缝合伤")
    return 0


if __name__ == "__main__":
    sys.exit(main())