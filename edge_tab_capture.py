"""Edge 标签页音频接收器。

接收由 edge_tab_extension 推送的 WebSocket 音频流：
  - 文本帧: {"type": "hello", "title": ..., "url": ..., "sampleRate": 16000}
  - 二进制帧: float32 little-endian、16kHz 单声道 PCM

服务端以 set_tts_mute 文本帧控制扩展回放，音频采集持续运行。
输出与 WASAPI 回环完全一致的 16k 单声道 float32 块，供 VAD/ASR 无缝消费。
"""

import base64
import hashlib
import json
import logging
import os
import queue
import socket
import struct
import threading
import time

import numpy as np

log = logging.getLogger("LiveTranslate.TabAudio")

_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_DEFAULT_HOST = "127.0.0.1"
# 端口可用环境变量覆盖（测试用独立端口，避免与真实扩展连接冲突）
_DEFAULT_PORT = int(os.environ.get("LT_TAB_PORT", "8799"))


class _WSConnectionClosed(Exception):
    pass


class TabAudioServer:
    """本机 WebSocket 服务端：接受 Edge 扩展推送的单标签页 PCM 音频。"""

    def __init__(self, host=_DEFAULT_HOST, port=_DEFAULT_PORT,
                 sample_rate=16000, chunk_samples=512):
        self.host = host
        self.port = port
        self.sample_rate = sample_rate
        self.chunk_samples = int(chunk_samples)
        self.chunk_bytes = int(chunk_samples) * 4  # float32

        self._queue = queue.Queue(maxsize=512)
        self._listen_sock = None
        self._client_sock = None
        self._thread = None
        self._running = False
        self._lock = threading.Lock()
        self._send_lock = threading.Lock()
        self._tts_muted = False

        # 状态（供 UI 轮询）
        self.connected = False
        self.tab_title = None
        self.tab_url = None
        self.last_error = None
        self._stats_rx_chunks = 0

    # ── 生命周期 ──

    def start(self):
        if self._running:
            return
        self._running = True
        self._thread = threading.Thread(target=self._serve_loop, daemon=True,
                                        name="EdgeTabAudioServer")
        self._thread.start()
        log.info(f"Edge tab audio server listening on {self.host}:{self.port}")

    def stop(self):
        self._running = False
        with self._lock:
            srv = self._listen_sock
            cli = self._client_sock
            if self.connected and self._tts_muted and cli is not None:
                self._send_text_frame(cli, {"type": "set_tts_mute", "muted": False})
            self._tts_muted = False
            self._listen_sock = None
            self._client_sock = None
        for s in (srv, cli):
            if s is not None:
                try:
                    s.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                try:
                    s.close()
                except OSError:
                    pass
        if self._thread:
            self._thread.join(timeout=3)
            self._thread = None
        self.connected = False
        self.tab_title = None
        self.tab_url = None
        log.info("Edge tab audio server stopped")

    def set_tts_mute(self, muted: bool):
        with self._lock:
            self._tts_muted = bool(muted)
            if self.connected and self._client_sock is not None:
                self._send_mute_state(self._client_sock)

    def _send_mute_state(self, sock):
        self._send_text_frame(sock, {"type": "set_tts_mute", "muted": self._tts_muted})

    def _send_text_frame(self, sock, message):
        self._send_frame(sock, 0x1, json.dumps(message).encode("utf-8"))

    def status(self) -> dict:
        return {
            "connected": self.connected,
            "title": self.tab_title,
            "url": self.tab_url,
            "port": self.port,
            "error": self.last_error,
        }

    def get_chunk(self, timeout=1.0):
        """取一个 16k 单声道 float32 块；超时返回 None（调用方补静音）。"""
        try:
            return self._queue.get(timeout=timeout)
        except queue.Empty:
            return None

    # ── 服务线程 ──

    def _serve_loop(self):
        while self._running:
            try:
                ls = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                ls.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                ls.bind((self.host, self.port))
                ls.listen(1)
                ls.settimeout(1.0)
                with self._lock:
                    self._listen_sock = ls
                self.last_error = None
                break
            except OSError as e:
                log.warning(f"Edge tab audio server bind failed ({e}); retrying in 3s")
                self.last_error = str(e)
                try:
                    ls.close()
                except Exception:
                    pass
                for _ in range(30):
                    if not self._running:
                        return
                    time.sleep(0.1)

        while self._running:
            try:
                conn, addr = ls.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            if addr[0] != "127.0.0.1":
                log.warning(f"Rejecting non-local WS client: {addr}")
                try:
                    conn.close()
                except OSError:
                    pass
                continue
            # 只允许一个客户端；新连接顶掉旧的
            with self._lock:
                old = self._client_sock
                self._client_sock = conn
                self.connected = False
                self.tab_title = self.tab_url = None
            if old is not None:
                try:
                    old.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                try:
                    old.close()
                except OSError:
                    pass
            threading.Thread(target=self._client_loop, args=(conn,),
                             daemon=True, name="EdgeTabWSClient").start()

        with self._lock:
            self._listen_sock = None
        try:
            ls.close()
        except OSError:
            pass

    # ── 单客户端处理 ──

    def _client_loop(self, sock: socket.socket):
        try:
            self._handshake(sock)
            with self._lock:
                if self._client_sock is not sock:
                    return
                self.connected = True
                self._send_mute_state(sock)
            log.info("Edge tab extension connected")
            self._read_frames(sock)
        except _WSConnectionClosed:
            pass
        except Exception as e:
            log.warning(f"Edge tab WS client error: {e}")
        finally:
            with self._lock:
                if self._client_sock is sock:
                    self._client_sock = None
                    self.connected = False
            try:
                sock.close()
            except OSError:
                pass
            log.info("Edge tab extension disconnected")

    @staticmethod
    def _recv_exact(sock, n: int, deadline=None) -> bytes:
        buf = bytearray()
        while len(buf) < n:
            if deadline is not None and time.monotonic() > deadline:
                raise _WSConnectionClosed()
            try:
                data = sock.recv(n - len(buf))
            except socket.timeout:
                continue
            if not data:
                raise _WSConnectionClosed()
            buf.extend(data)
        return bytes(buf)

    def _handshake(self, sock):
        sock.settimeout(0.5)
        deadline = time.monotonic() + 10.0
        raw = bytearray()
        while b"\r\n\r\n" not in raw:
            raw.extend(self._recv_exact(sock, 1, deadline))
            if len(raw) > 16384:
                raise _WSConnectionClosed()
        head = raw.decode("latin-1", errors="replace")
        lines = head.split("\r\n")
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, _, v = line.partition(":")
                headers[k.strip().lower()] = v.strip()
        if headers.get("upgrade", "").lower() != "websocket":
            raise _WSConnectionClosed()
        key = headers.get("sec-websocket-key")
        if not key:
            raise _WSConnectionClosed()
        accept = base64.b64encode(
            hashlib.sha1((key + _WS_GUID).encode("ascii")).digest()
        ).decode("ascii")
        resp = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        )
        sock.sendall(resp.encode("ascii"))

    def _read_frames(self, sock):
        frag = bytearray()
        frag_opcode = None
        while True:
            try:
                hdr = self._recv_exact(sock, 2)
            except _WSConnectionClosed:
                return
            b0, b1 = hdr[0], hdr[1]
            fin = bool(b0 & 0x80)
            opcode = b0 & 0x0F
            masked = bool(b1 & 0x80)
            length = b1 & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._recv_exact(sock, 2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._recv_exact(sock, 8))[0]
            if length > 64 * 1024 * 1024:
                raise _WSConnectionClosed()
            mask_key = self._recv_exact(sock, 4) if masked else None
            payload = self._recv_exact(sock, length) if length else b""
            if masked:
                payload = bytes(
                    b ^ mask_key[i % 4] for i, b in enumerate(payload)
                )

            if opcode == 0x8:  # close
                return
            if opcode == 0x9:  # ping → pong
                self._send_frame(sock, 0xA, payload)
                continue
            if opcode == 0xA:  # pong
                continue

            if opcode == 0x0:  # continuation
                frag.extend(payload)
                if fin:
                    opcode = frag_opcode
                    payload = bytes(frag)
                    frag = bytearray()
                    frag_opcode = None
                else:
                    continue
            elif not fin:  # start of fragmented message
                frag_opcode = opcode
                frag = bytearray(payload)
                continue

            if opcode == 0x1:  # text (hello / 状态)
                self._on_text(sock, payload)
            elif opcode == 0x2:  # binary PCM
                self._on_audio(payload)

    def _send_frame(self, sock, opcode: int, payload: bytes):
        try:
            n = len(payload)
            head = bytes([0x80 | opcode])
            if n < 126:
                head += bytes([n])
            elif n <= 0xFFFF:
                head += bytes([126]) + struct.pack(">H", n)
            else:
                head += bytes([127]) + struct.pack(">Q", n)
            with self._send_lock:
                sock.sendall(head + payload)
        except OSError:
            pass

    def _on_text(self, sock, payload: bytes):
        try:
            msg = json.loads(payload.decode("utf-8", errors="replace"))
        except (ValueError, UnicodeError):
            return
        if isinstance(msg, dict) and msg.get("type") == "hello":
            with self._lock:
                if self._client_sock is sock:
                    self.tab_title = msg.get("title") or None
                    self.tab_url = msg.get("url") or None
                    self._send_mute_state(sock)
                    log.info(f"Edge tab streaming: '{self.tab_title}' ({self.tab_url})")

    def _on_audio(self, payload: bytes):
        n = len(payload) // 4
        if n == 0:
            return
        audio = np.frombuffer(payload[: n * 4], dtype=np.float32)
        audio = audio.astype(np.float32, copy=True)
        # 切成与 WASAPI 回环一致的块
        i = 0
        while i + self.chunk_samples <= len(audio):
            chunk = audio[i: i + self.chunk_samples]
            try:
                self._queue.put_nowait(chunk)
            except queue.Full:
                try:
                    self._queue.get_nowait()  # 丢弃最旧，保证实时性
                except queue.Empty:
                    pass
                try:
                    self._queue.put_nowait(chunk)
                except queue.Full:
                    pass
                # 可观测性：丢块原本完全静默，音频空洞无法用日志排除
                self._stats_dropped_chunks = getattr(self, "_stats_dropped_chunks", 0) + 1
                if self._stats_dropped_chunks % 50 == 1:
                    log.warning(
                        f"Tab audio queue full (maxsize={self._queue.maxsize}), "
                        f"dropped oldest chunk; total dropped={self._stats_dropped_chunks}, "
                        f"rx_chunks={self._stats_rx_chunks}"
                    )
            i += self.chunk_samples
            self._stats_rx_chunks += 1
