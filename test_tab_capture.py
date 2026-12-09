r"""Edge 标签页音频链路冒烟测试（无需浏览器/扩展）。

模拟扩展端：
  1. 完成 RFC6455 握手
  2. 发送 hello 文本帧（带 mask）
  3. 发送 float32 PCM 二进制帧（带 mask）

验证：
  - TabAudioServer 正确解析帧、切块、状态更新
  - AudioCapture(edge_tab) 输出与 WASAPI 同格式的 16k 单声道块
  - 断流时 get_chunk 超时返回 None（上层补静音）

用法：
  .venv/Scripts/python.exe test_tab_capture.py
"""

import base64
import os
import socket
import struct
import sys
import threading
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from edge_tab_capture import TabAudioServer  # noqa: E402

# 端口可用环境变量覆盖（避免与运行中的扩展真实连接冲突；默认 8799）
PORT = int(os.environ.get("LT_TAB_PORT", "8799"))


def ws_frame(opcode, payload: bytes, fin=True, masked=True):
    b0 = (0x80 if fin else 0) | opcode
    n = len(payload)
    mask_bit = 0x80 if masked else 0
    if n < 126:
        head = bytes([b0, mask_bit | n])
    elif n <= 0xFFFF:
        head = bytes([b0, mask_bit | 126]) + struct.pack(">H", n)
    else:
        head = bytes([b0, mask_bit | 127]) + struct.pack(">Q", n)
    if masked:
        key = b"\x01\x02\x03\x04"
        masked_payload = bytes(b ^ key[i % 4] for i, b in enumerate(payload))
        return head + key + masked_payload
    return head + payload


class FakeExtension:
    def __init__(self, port=PORT):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=5)

    def handshake(self):
        key = base64.b64encode(b"0123456789abcdef").decode()
        req = (
            "GET / HTTP/1.1\r\n"
            "Host: 127.0.0.1\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode("ascii"))
        resp = b""
        while b"\r\n\r\n" not in resp:
            resp += self.sock.recv(256)
        assert b"101" in resp.split(b"\r\n")[0], f"handshake failed: {resp[:120]}"
        print("  [client] handshake OK")

    def send_text(self, text: str):
        self.sock.sendall(ws_frame(0x1, text.encode("utf-8")))

    def send_pcm(self, samples: np.ndarray):
        self.sock.sendall(ws_frame(0x2, samples.astype(np.float32).tobytes()))

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


def test_server_roundtrip():
    print("[1] TabAudioServer 帧解析/切块测试")
    server = TabAudioServer(port=PORT, sample_rate=16000, chunk_samples=512)
    server.start()
    time.sleep(0.3)

    client = FakeExtension()
    client.handshake()
    time.sleep(0.2)

    client.send_text(
        '{"type":"hello","title":"Demo Livestream Tab","url":"https://example.com/live","sampleRate":16000}'
    )
    time.sleep(0.2)
    assert server.connected, "server should report connected"
    assert "Demo Livestream Tab" in (server.tab_title or ""), f"bad title: {server.tab_title}"
    print(f"  [server] status: connected={server.connected} title={server.tab_title}")

    # 2048 采样 = 4 块 * 512
    ramp = np.linspace(0.0, 1.0, 2048, dtype=np.float32)
    client.send_pcm(ramp)
    chunks = []
    deadline = time.time() + 3
    while time.time() < deadline and len(chunks) < 4:
        c = server.get_chunk(timeout=0.5)
        if c is not None:
            chunks.append(c)
    assert len(chunks) == 4, f"expected 4 chunks, got {len(chunks)}"
    for i, c in enumerate(chunks):
        assert c.shape == (512,), f"chunk {i} shape {c.shape}"
    merged = np.concatenate(chunks)
    assert np.allclose(merged, ramp), "PCM data corrupted"
    print(f"  [server] received {len(chunks)} chunks x 512 samples, data intact")

    client.close()
    time.sleep(0.3)
    assert not server.connected
    assert server.get_chunk(timeout=0.2) is None, "should return None on empty"
    print("  [server] disconnect detected, get_chunk -> None (补静音路径)")

    server.stop()
    print("[1] PASS")


def test_audiocapture_edge_tab():
    print("[2] AudioCapture(edge_tab) 集成测试")
    from audio_capture import AudioCapture

    cap = AudioCapture(sample_rate=16000, chunk_duration=0.032)
    cap.set_source("edge_tab")
    cap.start()
    time.sleep(0.3)

    client = FakeExtension()
    client.handshake()
    time.sleep(0.2)
    client.send_text(
        '{"type":"hello","title":"test tab","url":"about:blank","sampleRate":16000}'
    )
    time.sleep(0.2)

    ramp = np.linspace(-0.5, 0.5, 4096, dtype=np.float32)
    client.send_pcm(ramp)

    # 断流期间上层会补静音块（VAD 收尾路径），这里只收集非静音块做数据比对
    audio_chunks = []
    deadline = time.time() + 5
    while time.time() < deadline and len(audio_chunks) < 8:
        item = cap.get_audio(timeout=0.5)
        if item is None:
            continue
        a, _ = item
        rms = float(np.sqrt(np.mean(a**2)))
        if rms > 0.05:
            audio_chunks.append(a)
    assert len(audio_chunks) == 8, f"expected 8 audio chunks, got {len(audio_chunks)}"
    assert all(a.shape == (512,) for a in audio_chunks), "chunk size mismatch"
    merged = np.concatenate(audio_chunks)
    assert np.allclose(merged, ramp[: len(merged)]), "audio data mismatch"
    rms = float(np.sqrt(np.mean(merged**2)))
    assert rms > 0.1, f"rms too low: {rms}"
    print(f"  [audio] {len(audio_chunks)} chunks, rms={rms:.3f} (非静音, VAD 可见)")

    # 断流：静音路径（不阻塞、不悬挂）——上层会持续收到静音块，
    # VAD 由此正常收尾；服务器层 get_chunk 则返回 None（见 [1]）
    client.close()
    time.sleep(0.3)
    t0 = time.time()
    item = cap.get_audio(timeout=1.0)
    if item is not None:
        a, _ = item
        assert float(np.sqrt(np.mean(a**2))) < 1e-4, "断开后应收到静音块"
    assert time.time() - t0 < 1.5, "get_audio 不应阻塞"
    print("  [audio] 断流后收到静音块/超时，无阻塞")

    status = cap.get_tab_status()
    assert status is not None and status.get("connected") is False
    print(f"  [audio] get_tab_status: {status}")

    cap.stop()
    print("[2] PASS")


if __name__ == "__main__":
    test_server_roundtrip()
    test_audiocapture_edge_tab()
    print("ALL TESTS PASSED")
