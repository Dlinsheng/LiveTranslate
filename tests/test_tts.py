import ast
import io
import json
import py_compile
import socket
import threading
import time
import wave
from contextlib import closing, contextmanager
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import numpy as np
import pytest
import yaml

from edge_tab_capture import TabAudioServer
from tts_engine import (
    AudioChunk,
    DeepSeekTTSProvider,
    LocalHTTPTTSProvider,
    OpenAICompatTTSProvider,
    TTSManager,
    TTS_PROVIDER_REGISTRY,
    _WASAPISink,
    load_tts_settings,
    resolve_tts_profile,
    tts_profile_defaults,
)


ROOT = Path(__file__).resolve().parents[1]
CONFIG = yaml.safe_load((ROOT / "config.yaml").read_text(encoding="utf-8"))


class PacketStream(httpx.SyncByteStream):
    def __init__(self, packets):
        self.packets = packets
        self.read = 0
        self.closed = False

    def __iter__(self):
        for packet in self.packets:
            self.read += 1
            yield packet

    def close(self):
        self.closed = True


def wav_bytes(pcm, rate=16000, channels=1):
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setparams((channels, 2, rate, 0, "NONE", "not compressed"))
        wav.writeframes(pcm)
    return buffer.getvalue()


def test_deepseek_request_pcm_chunks_and_cancellation():
    pcm = np.array([128, -1024, 32767, -32768], dtype="<i2")
    data = pcm.tobytes()
    packets = PacketStream([data[:1], data[1:5], data[5:]])
    requests = []

    def respond(request):
        requests.append(request)
        return httpx.Response(200, stream=packets, headers={"Content-Type": "audio/pcm"})

    cancel = threading.Event()
    profile = {**tts_profile_defaults(), "api_key": "deepseek-test-key"}
    with closing(DeepSeekTTSProvider(profile, transport=httpx.MockTransport(respond))) as provider:
        cancel.set()
        assert list(provider.synthesize_stream("Hello", "tide", 1.2, cancel)) == []
        assert requests == []
        cancel.clear()
        chunks = provider.synthesize_stream("Hello", "tide", 1.2, cancel)
        first = next(chunks)
        np.testing.assert_array_equal(first.pcm, pcm[:2])
        assert (first.sample_rate, first.channels) == (24000, 1)
        assert packets.read == 2
        cancel.set()
        assert list(chunks) == []
        assert packets.read == 2
        assert packets.closed

        packets = PacketStream([data[:1], data[1:5], data[5:]])
        cancel.clear()
        all_chunks = list(provider.synthesize_stream("Hello", "tide", 1.2, cancel))
        np.testing.assert_array_equal(np.concatenate([chunk.pcm for chunk in all_chunks]), pcm)

    request = requests[0]
    assert str(request.url) == "https://api.deepseek.com/v1/tools/tts"
    assert request.method == "POST"
    assert request.headers["Authorization"] == "Bearer deepseek-test-key"
    assert json.loads(request.content) == {
        "text": "Hello", "voice_id": "tide", "format": "pcm", "filter_markdown": True,
    }


@pytest.mark.parametrize("audio_format", ["pcm", "wav"])
def test_openai_compatible_streaming_and_extra_body(audio_format):
    pcm = np.array([10, -20, 30, -40], dtype="<i2")
    body = pcm.tobytes()
    rate = 16000
    channels = 2
    if audio_format == "wav":
        body = wav_bytes(body, rate, channels)
    packets = PacketStream([body[:3], body[3:-3], body[-3:]])

    def respond(request):
        assert str(request.url) == "https://example.test/v1/audio/speech"
        assert request.method == "POST"
        assert request.headers["Authorization"] == "Bearer compatible-test-key"
        assert json.loads(request.content) == {
            "model": "test-voice", "input": "Read this", "voice": "nova",
            "response_format": audio_format, "speed": 1.1, "instructions": "Softly",
        }
        return httpx.Response(200, stream=packets)

    profile = {
        **tts_profile_defaults("openai_compat"),
        "api_base": "https://example.test/v1/audio/speech",
        "api_key": "compatible-test-key",
        "response_format": audio_format,
        "pcm_sample_rate": rate,
        "pcm_channels": channels,
        "extra_body": {"instructions": "Softly", "model": "test-voice"},
    }
    with closing(OpenAICompatTTSProvider(profile, transport=httpx.MockTransport(respond))) as provider:
        chunks = provider.synthesize_stream("Read this", "nova", 1.1, threading.Event())
        first = next(chunks)
        assert packets.read == 2
        buffer = [first, *chunks]
    assert all((chunk.sample_rate, chunk.channels) == (rate, channels) for chunk in buffer)
    np.testing.assert_array_equal(np.concatenate([chunk.pcm for chunk in buffer]), pcm)


def test_local_http_detects_wav_and_maps_query_fields():
    pcm = np.array([23, -8192, 8192], dtype="<i2")
    body = wav_bytes(pcm.tobytes(), rate=22050)

    def respond(request):
        assert request.method == "GET"
        assert request.url.path == "/tts"
        assert "authorization" not in request.headers
        assert dict(request.url.params) == {
            "fixed": "yes", "input": "Local test", "voice": "default", "preset": "stream",
        }
        return httpx.Response(200, stream=PacketStream([body[:11], body[11:46], body[46:]]))

    profile = {
        **tts_profile_defaults("local_http"),
        "api_base": "http://127.0.0.1:9880/tts?fixed=yes",
        "method": "GET", "request_fields": {"text": "input", "speed": None},
        "extra_body": {"preset": "stream"},
    }
    with closing(LocalHTTPTTSProvider(profile, transport=httpx.MockTransport(respond))) as provider:
        chunks = list(provider.synthesize_stream("Local test", "default", 1.0, threading.Event()))
    assert all((chunk.sample_rate, chunk.channels) == (22050, 1) for chunk in chunks)
    np.testing.assert_array_equal(np.concatenate([chunk.pcm for chunk in chunks]), pcm)


def test_defaults_and_same_origin_key_reuse_leave_saved_settings_intact():
    settings = load_tts_settings(CONFIG)
    assert settings["tts_enabled"] is False
    assert settings["tts_sync_subtitle"] is False
    assert settings["tts_mute_tab"] and settings["tts_loopback_guard"]
    active = settings["tts_profiles"][settings["tts_active_profile"]]
    assert active["provider"] == "deepseek"
    assert active["api_base"] == "https://api.deepseek.com/v1"
    assert active["voice"] == "stella"
    assert active["voices"] == ["stella", "tide"]
    assert active["api_key"] == ""
    assert active["reuse_translation_key"] is True

    saved = {"tts_profiles": [active], "tts_enabled": True}
    original = deepcopy(saved)
    profile = load_tts_settings(CONFIG, saved)["tts_profiles"][0]
    other_origins = [
        {"api_base": base, "api_key": "other-origin"}
        for base in (
            "http://api.deepseek.com/v1",
            "https://api.deepseek.com:0/v1",
            "https://api.deepseek.com:444/v1",
            "https://api.deepseek.com.example.test/v1",
            "https://api.deepseek.com@wrong.example/v1",
            "https://api.deepseek.com:bad/v1",
        )
    ]
    matching = {"api_base": "https://API.DEEPSEEK.COM:443/other/path", "api_key": "same-origin"}
    assert resolve_tts_profile(profile, other_origins)["api_key"] == ""
    assert resolve_tts_profile(profile, [*other_origins, matching])["api_key"] == "same-origin"
    assert resolve_tts_profile({**profile, "api_key": "explicit"}, [matching])["api_key"] == "explicit"
    assert resolve_tts_profile({**profile, "reuse_translation_key": False}, [matching])["api_key"] == ""
    assert profile == active
    assert saved == original
    assert load_tts_settings(CONFIG, {"tts_profiles": [{"provider": []}]})["tts_profiles"] == [active]


def wait_for(predicate, timeout=3):
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() >= deadline:
            pytest.fail("Timed out waiting for the expected state")
        time.sleep(0.005)


@pytest.fixture
def playback(monkeypatch):
    release = threading.Event()
    started = threading.Event()
    written = []
    spoken = []

    class Provider:
        speed_on_client = False

        def __init__(self, _profile):
            pass

        def synthesize_stream(self, text, _voice, _speed, _cancel):
            spoken.append(text)
            yield AudioChunk(np.array([-32768, 1000, 32767], dtype=np.int16), 24000)

        def close(self):
            pass

    class Sink:
        def write(self, audio, rate, device, _cancel, begin):
            written.append((audio.copy(), rate, device))
            begin()
            started.set()

        def drain(self, cancel):
            while not cancel.is_set() and not release.wait(0.01):
                pass

        def close(self):
            pass

    profile = tts_profile_defaults()
    monkeypatch.setitem(TTS_PROVIDER_REGISTRY, "deepseek", Provider)
    manager = TTSManager(profile, sink_factory=Sink)
    try:
        yield SimpleNamespace(
            manager=manager, profile=profile, release=release,
            started=started, written=written, spoken=spoken,
        )
    finally:
        manager.stop()


@pytest.mark.parametrize(
    ("policy", "submitted", "played", "dropped"),
    [
        ("drop_oldest", [2, 3, 4], [1, 3, 4], [2]),
        ("interrupt", [2], [1, 2], [1]),
        ("keep_all", list(range(2, 18)), list(range(1, 18)), []),
    ],
)
def test_playback_queue_policies(playback, policy, submitted, played, dropped):
    manager = playback.manager
    manager.update_config(playback.profile, queue_policy=policy)
    manager.set_enabled(True)
    results = {}

    def enqueue(msg_id):
        return manager.enqueue(
            msg_id, f"Message {msg_id}",
            on_finished=lambda status, _detail: results.__setitem__(msg_id, status),
        )

    assert enqueue(1)
    assert playback.started.wait(3)
    for msg_id in submitted:
        assert enqueue(msg_id)
    if policy == "keep_all":
        assert not enqueue(18)
    playback.release.set()
    wait_for(lambda: len(results) == 1 + len(submitted))
    assert playback.spoken == [f"Message {msg_id}" for msg_id in played]
    assert results == {msg_id: "cancelled" if msg_id in dropped else "done"
                       for msg_id in (1, *submitted)}


def test_playback_volume_filter_and_loopback_gate(playback):
    manager = playback.manager
    assert not manager.loopback_gate()
    assert not manager.enqueue(1, "Disabled")
    manager.update_config(playback.profile, device="Headphones", volume=2)
    manager.set_enabled(True)
    for text in (None, "", " 。…!? ", "[error: unavailable]", " [ERROR: timeout]"):
        assert not manager.enqueue(1, text)
    finished = threading.Event()
    assert manager.enqueue(2, "文字", on_finished=lambda *_: finished.set())
    assert playback.started.wait(3)
    assert manager.loopback_gate(tail=0)
    audio, rate, device = playback.written[0]
    np.testing.assert_allclose(audio, [-1, 2000 / 32768, 1])
    assert (rate, device) == (24000, "Headphones")
    playback.release.set()
    assert finished.wait(3)
    assert not manager.is_speaking
    assert manager.loopback_gate(tail=60)
    assert not manager.loopback_gate(tail=0)
    assert playback.spoken == ["文字"]


@pytest.mark.parametrize("rate", [24000, 96000])
def test_wasapi_single_sample_chunks_preserve_resampler_phase(rate):
    pcm = np.linspace(-1, 1, 20, dtype=np.float32)

    def collect(chunks):
        sink = _WASAPISink()
        assert sink._previous_sample is None and sink._phase == 0
        sink._rate = 44100
        sink._channels = 1
        sink._block_frames = 256
        sink._stream = SimpleNamespace(is_active=lambda: True)
        cancel = threading.Event()
        blocks = []
        for chunk in chunks:
            sink._write_blocks(chunk, rate, cancel, lambda: None)
            assert sink._phase >= -1
            while not sink._blocks.empty():
                data, *_ = sink._blocks.get_nowait()
                blocks.append(np.frombuffer(data, dtype=np.float32))
        return np.concatenate(blocks)

    chunks = [pcm[:0], *np.split(pcm, len(pcm))]
    np.testing.assert_allclose(collect(chunks), collect([pcm]), atol=1e-6)


def read_server_frame(stream, opcode):
    header = stream.read(2)
    assert len(header) == 2
    assert header[0] == 0x80 | opcode
    assert header[1] < 126  # The server sends unmasked, short frames.
    payload = stream.read(header[1])
    assert len(payload) == header[1]
    return payload


def send_client_frame(sock, opcode, payload):
    mask = b"abcd"
    assert len(payload) < 126
    sock.sendall(bytes([0x80 | opcode, 0x80 | len(payload)]) + mask
                 + bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload)))


@contextmanager
def tab_client(address):
    with socket.create_connection(address, timeout=3) as sock:
        sock.sendall(
            b"GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n"
            b"Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
            b"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        with sock.makefile("rb") as stream:
            assert stream.readline().startswith(b"HTTP/1.1 101 ")
            headers = {}
            for line in iter(stream.readline, b"\r\n"):
                assert line
                key, value = line.split(b":", 1)
                headers[key.lower()] = value.strip()
            assert headers[b"sec-websocket-accept"] == b"s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
            yield sock, stream


def test_edge_tab_socket_mute_send_receive_reconnect_and_stop():
    server = TabAudioServer(port=0, chunk_samples=2)
    server.start()
    try:
        wait_for(lambda: server._listen_sock is not None)
        address = server._listen_sock.getsockname()
        with tab_client(address) as (sock, stream):
            assert json.loads(read_server_frame(stream, 1)) == {"type": "set_tts_mute", "muted": False}
            server.set_tts_mute(True)
            assert json.loads(read_server_frame(stream, 1)) == {"type": "set_tts_mute", "muted": True}
            send_client_frame(sock, 1, b'{"type":"hello","title":"Test tab"}')
            assert json.loads(read_server_frame(stream, 1)) == {"type": "set_tts_mute", "muted": True}
            assert server.status()["title"] == "Test tab"
            samples = np.array([0.125, -0.125], dtype="<f4")
            send_client_frame(sock, 2, samples.tobytes())
            np.testing.assert_array_equal(server.get_chunk(timeout=3), samples)
            send_client_frame(sock, 9, b"ping")
            assert read_server_frame(stream, 10) == b"ping"
        with tab_client(address) as (_sock, stream):
            assert json.loads(read_server_frame(stream, 1)) == {"type": "set_tts_mute", "muted": True}
            server.stop()
            assert json.loads(read_server_frame(stream, 1)) == {"type": "set_tts_mute", "muted": False}
    finally:
        server.stop()


TTS_MODULES = (
    "tts_engine.py", "dialogs.py", "control_panel.py", "subtitle_overlay.py",
    "subtitle_window.py", "main.py",
)


@pytest.mark.parametrize("language", ["en", "zh"])
def test_i18n(language):
    required = {
        *(f"tts_provider_{provider}" for provider in TTS_PROVIDER_REGISTRY),
        *(f"tts_policy_{policy}" for policy in ("drop_oldest", "interrupt", "keep_all")),
        *(f"tts_test_{status}" for status in ("done", "cancelled", "error")),
        *(f"proxy_{mode}" for mode in ("none", "system", "custom")),
    }
    for name in TTS_MODULES:
        tree = ast.parse((ROOT / name).read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "t":
                arg = node.args[0]
                if isinstance(arg, (ast.Constant, ast.IfExp)):
                    required.update(part.value for part in ast.walk(arg)
                                    if isinstance(part, ast.Constant) and isinstance(part.value, str))
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                key = node.value
                if key == "tab_tts" or (
                    key.startswith("tts_") and key.isidentifier() and not key.endswith("_")
                    and key not in {"tts_active_profile", "tts_enabled"}
                ):
                    required.add(key)
    entries = yaml.safe_load((ROOT / "i18n" / f"{language}.yaml").read_text(encoding="utf-8"))
    assert not (required - entries.keys())
    assert all(entries[key].strip() for key in required)


def test_py_compile():
    for name in (*TTS_MODULES, "audio_capture.py", "edge_tab_capture.py", "tests/test_tts.py"):
        py_compile.compile(str(ROOT / name), doraise=True)


@pytest.fixture(scope="module")
def qt_app():
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("QT_QPA_PLATFORM", "offscreen")
        import main  # Import torch before Qt on Windows.
        from PyQt6.QtWidgets import QApplication

        app = QApplication.instance() or QApplication([])
        yield app, main


@pytest.fixture
def panel(qt_app, monkeypatch):
    import audio_capture
    import control_panel

    writes = []
    monkeypatch.setattr(audio_capture, "list_output_devices", lambda: ["Headphones", "Headphones"])
    monkeypatch.setattr(audio_capture, "list_input_devices", lambda: [])
    monkeypatch.setattr(control_panel, "_save_settings", lambda settings: writes.append(deepcopy(settings)))
    widget = control_panel.ControlPanel(CONFIG, saved_settings={"tts_output_device": "Unplugged"})
    try:
        yield widget, writes
    finally:
        widget._save_timer.stop()
        widget.close()


def test_offscreen_dialog_and_panel_profile_controls(qt_app, panel, monkeypatch):
    import control_panel
    from dialogs import TTSEditDialog
    from PyQt6.QtWidgets import QComboBox

    widget, writes = panel
    dialog = TTSEditDialog(widget)
    assert dialog.get_data()["voice"] == "stella"
    for provider in ("openai_compat", "local_http"):
        dialog._provider.setCurrentIndex(dialog._provider.findData(provider))
        profile = dialog.get_data()
        assert profile["provider"] == provider
        assert profile["voice"] == tts_profile_defaults(provider)["voice"]
    dialog._request_fields.setPlainText('{"text": 17}')
    with pytest.raises(ValueError, match="Invalid TTS JSON"):
        dialog.get_data()
    dialog.close()

    panel_output = next(combo for combo in widget.findChildren(QComboBox)
                        if combo.currentData() == "Unplugged")
    assert panel_output.count() == 3  # Default, one connected device, and the saved device.
    panel_output.setCurrentIndex(panel_output.findData("Headphones"))
    assert widget.get_settings()["tts_output_device"] == "Headphones"
    widget.set_tts_voice("tide")
    assert widget.get_active_tts_profile()["voice"] == "tide"
    assert widget._tts_voice.currentData() == "tide"

    monkeypatch.setattr(control_panel, "TTSEditDialog", lambda *_: SimpleNamespace(
        exec=lambda: True, get_data=lambda: tts_profile_defaults("local_http"),
    ))
    widget._edit_tts_profiles("add")
    assert widget._tts_list.count() == 2
    widget._activate_tts_profile(1)
    assert widget.get_active_tts_profile()["provider"] == "local_http"
    assert widget._tts_voice.currentData() == "default"
    widget._edit_tts_profiles("copy")
    assert widget._tts_list.count() == 3
    widget._activate_tts_profile(2)
    assert widget.get_active_tts_profile()["name"] != widget.get_settings()["tts_profiles"][1]["name"]
    monkeypatch.setattr(control_panel, "TTSEditDialog", lambda *_: SimpleNamespace(
        exec=lambda: True, get_data=lambda: tts_profile_defaults("openai_compat"),
    ))
    widget._edit_tts_profiles("edit")
    assert widget.get_active_tts_profile()["provider"] == "openai_compat"
    widget._edit_tts_profiles("delete")
    assert widget.get_active_tts_profile()["provider"] == "local_http"
    widget._edit_tts_profiles("delete")
    assert widget.get_active_tts_profile()["voice"] == "tide"
    assert not widget._tts_remove_button.isEnabled()
    widget.set_tts_enabled(True)
    assert writes[-1]["tts_enabled"] is True


@pytest.fixture
def live_app(qt_app, monkeypatch):
    _app, main = qt_app
    audio = Mock(_audio_source="system")
    audio.set_source.side_effect = lambda source: setattr(audio, "_audio_source", source)
    vad = Mock()
    vad.flush.return_value = None
    tts = Mock()
    tts.enqueue.return_value = True
    tts.speak_test.return_value = True
    monkeypatch.setattr(main, "AudioCapture", lambda **_: audio)
    monkeypatch.setattr(main, "VADProcessor", lambda **_: vad)
    monkeypatch.setattr(main, "TTSManager", lambda: tts)
    monkeypatch.setattr(main, "Translator", Mock())
    monkeypatch.setattr(main, "TranscriptWriter", Mock())
    live = main.LiveTranslateApp(CONFIG)
    monkeypatch.setattr(live, "_capture_loop", lambda: None)
    monkeypatch.setattr(live, "_asr_loop", lambda: None)
    monkeypatch.setattr(live, "_mem_snapshot", lambda: {
        "rss": live._mem_baseline_mb, "gpu_alloc": 0, "gpu_reserved": 0,
    })
    try:
        yield live, audio, tts
    finally:
        live.stop()


def test_panel_overlay_tray_lifecycle_and_test_callback(qt_app, panel, live_app, monkeypatch):
    from PyQt6.QtGui import QAction
    from subtitle_overlay import SubtitleOverlay

    app, main = qt_app
    widget, writes = panel
    live, audio, tts = live_app
    overlay = SubtitleOverlay(CONFIG["subtitle"])
    live.set_overlay(overlay)
    live.set_panel(widget)
    action = QAction("TTS", checkable=True)
    live.set_tts_action(action)

    def check_controls(enabled):
        assert widget._tts_enabled_check.isChecked() is enabled
        assert overlay._handle._tts_btn.isChecked() is enabled
        assert action.isChecked() is enabled
        assert writes[-1]["tts_enabled"] is enabled

    overlay._handle._tts_btn.click()
    check_controls(True)
    audio.set_tab_tts_mute.assert_called_with(False)
    audio.set_loopback_mute_gate.assert_called_with(tts.loopback_gate)
    live._on_settings_changed({"audio_source": "edge_tab"})
    audio.set_loopback_mute_gate.assert_called_with(None)
    audio.set_tab_tts_mute.assert_called_with(False)
    live.start()
    audio.set_tab_tts_mute.assert_called_with(True)
    tts.set_enabled.assert_called_with(True)
    live.pause()
    audio.set_tab_tts_mute.assert_called_with(False)
    tts.set_enabled.assert_called_with(False)
    live.resume()
    audio.set_tab_tts_mute.assert_called_with(True)
    action.trigger()
    check_controls(False)
    audio.set_tab_tts_mute.assert_called_with(False)
    widget._tts_enabled_check.click()
    check_controls(True)
    audio.set_tab_tts_mute.assert_called_with(True)
    widget._set_tts_preference("tts_mute_tab", False)
    audio.set_tab_tts_mute.assert_called_with(False)
    widget._set_tts_preference("tts_mute_tab", True)
    audio.set_tab_tts_mute.assert_called_with(True)
    live._on_settings_changed({"audio_source": "system"})
    audio.set_tab_tts_mute.assert_called_with(False)
    audio.set_loopback_mute_gate.assert_called_with(tts.loopback_gate)
    widget._set_tts_preference("tts_loopback_guard", False)
    audio.set_loopback_mute_gate.assert_called_with(None)

    widget.models_list_changed.emit(
        [{"api_base": "https://api.deepseek.com/chat", "api_key": "matching-test-key"}], 0
    )
    assert tts.update_config.call_args.args[0]["api_key"] == "matching-test-key"
    assert widget.get_active_tts_profile()["api_key"] == ""
    widget.set_tts_voice("tide")
    assert tts.update_config.call_args.args[0]["voice"] == "tide"

    widget._tts_test_button.click()
    assert not widget._tts_test_button.isEnabled()
    assert tts.speak_test.call_args.args == (main.t("tts_test_sample"),)
    callback = tts.speak_test.call_args.kwargs["on_finished"]
    worker = threading.Thread(target=callback, args=("error", "HTTP 401"))
    worker.start()
    worker.join()
    assert not widget._tts_test_button.isEnabled()
    app.processEvents()
    assert widget._tts_test_button.isEnabled()
    assert widget._tts_status.text() == main.t("tts_test_error").format(detail="HTTP 401")

    live._on_settings_changed({"audio_source": "edge_tab"})
    audio.set_tab_tts_mute.assert_called_with(True)
    live.stop()
    audio.set_tab_tts_mute.assert_called_with(False)
    tts.stop.assert_called_once()
    next_manager = Mock()
    monkeypatch.setattr(main, "TTSManager", lambda: next_manager)
    live.start()
    audio.set_tab_tts_mute.assert_called_with(True)
    next_manager.set_enabled.assert_called_once_with(True)
    assert next_manager.update_config.call_args.args[0]["voice"] == "tide"
    overlay.close()


@pytest.mark.parametrize("completion", ["unsynced", "started", "error", "cancelled", "rejected"])
def test_translation_subtitle_wait_and_fallback(qt_app, live_app, completion):
    app, _main = qt_app
    live, _audio, tts = live_app
    sync = completion != "unsynced"
    live._on_tts_settings_changed({"tts_enabled": True, "tts_sync_subtitle": sync})
    live._translator.last_usage = (1, 2)
    live._translator.translate_iter.return_value = iter(["Par", "Parole"])
    live._overlay = Mock()
    live._target_language = "fr"
    subtitle_calls = []
    live.set_subtitle_window(SimpleNamespace(
        isVisible=lambda: True,
        update_text=lambda original, translations, *, immediate:
            subtitle_calls.append((threading.get_ident(), original, translations, immediate)),
    ))
    tts.enqueue.return_value = completion != "rejected"

    worker = threading.Thread(target=live._translate_async, args=(1, "Speech", "en"))
    worker.start()
    worker.join()
    live._overlay.update_streaming.assert_any_call(1, "Par")
    assert live._overlay.update_translation.call_args.args[:2] == (1, "Parole")
    assert tts.enqueue.call_args.args == (1, "Parole")
    callbacks = tts.enqueue.call_args.kwargs
    app.processEvents()
    if completion in ("started", "error", "cancelled"):
        assert subtitle_calls == []

        def finish():
            if completion == "started":
                callbacks["on_started"]()
                callbacks["on_finished"]("done", "")
            else:
                callbacks["on_finished"](completion, "test detail")

        worker = threading.Thread(target=finish)
        worker.start()
        worker.join()
        assert subtitle_calls == []
        app.processEvents()

    assert subtitle_calls == [(threading.get_ident(), "Speech", {"fr": "Parole"}, completion == "started")]


def test_synchronised_subtitle_bypasses_minimum_display_delay(qt_app, monkeypatch):
    from subtitle_window import SubtitleWindow

    window = SubtitleWindow()
    insert = Mock()
    monkeypatch.setattr(window, "_insert_sentence", insert)
    window._last_insert_time = time.monotonic() * 1000
    window.update_text("Default", {"en": "Default"})
    insert.assert_not_called()
    window.update_text("Sync", {"en": "Sync"}, immediate=True)
    insert.assert_called_once_with("Sync", {"en": "Sync"})
    assert not window._pending_segment_timers
    window.close()


def test_tts_preference_toggle_does_not_trigger_general_settings_or_asr_restart(qt_app, panel, live_app):
    app, _main = qt_app
    widget, _saved = panel
    live, _audio, _tts = live_app
    general_emits = []
    widget.settings_changed.connect(general_emits.append)

    widget._set_tts_preference("tts_mute_tab", False)
    widget._set_tts_preference("tts_mute_tab", True)
    assert not widget._save_timer.isActive()
    assert widget._tts_save_timer.isActive()
    widget._tts_save_timer.stop()
    app.processEvents()
    assert general_emits == []

    # Busy ASR worker with matching signature must never be torn down on settings sync.
    live.set_panel(widget)
    settings = widget.get_settings()
    engine_type = settings.get("asr_engine", "funasr")
    device = settings.get("asr_device", "cuda")
    hub = settings.get("hub", "ms")
    compute = live._config["asr"]["compute_type"]
    sig_model = settings.get("funasr_model") if engine_type == "funasr" else engine_type
    live._asr_ready = True
    live._asr_signature = (engine_type, sig_model, device, hub, compute)
    live._asr = SimpleNamespace(status="busy", pid=1234, shutdown=Mock())
    live._vad.flush.reset_mock()
    live._switch_asr_engine(engine_type)
    live._vad.flush.assert_not_called()


def test_fish_audio_provider_headers_context_emotion_and_voice_fetch():
    from tts_engine import (
        FishAudioTTSProvider,
        apply_fish_emotion_context,
        fetch_fish_audio_voices,
        tts_profile_defaults,
    )

    assert apply_fish_emotion_context("好舒服～", "auto", "s3-pro") == "[soft tone] 好舒服～"
    assert apply_fish_emotion_context("继续吧…", "auto", "s3-pro", ("嗯…",)) == "[whispering] 继续吧…"
    assert apply_fish_emotion_context("别动", "whispering", "s1") == "(whispering) 别动"
    assert apply_fish_emotion_context("[laughing] 哈哈", "auto", "s3-pro") == "[laughing] 哈哈"

    seen = []
    pcm = np.array([1000, -1000, 2000, -2000], dtype="<i2").tobytes()

    def tts_handler(request):
        seen.append((str(request.url), dict(request.headers), json.loads(request.content.decode("utf-8"))))
        return httpx.Response(200, headers={"content-type": "audio/pcm"}, content=pcm)

    profile = {
        **tts_profile_defaults("fish_audio"),
        "api_key": "fish-test-key",
        "model": "s3-pro",
        "voice": "voice_abc",
        "emotion_mode": "auto",
    }
    provider = FishAudioTTSProvider(profile, transport=httpx.MockTransport(tts_handler))
    try:
        chunks = list(provider.synthesize_stream("好舒服～", "voice_abc", 1.15, threading.Event(), context=("嗯…",)))
    finally:
        provider.close()
    assert len(chunks) == 1
    assert chunks[0].sample_rate == 24000
    url, headers, body = seen[0]
    assert url == "https://api.fish.audio/v1/tts"
    assert headers["authorization"] == "Bearer fish-test-key"
    assert headers["model"] == "s3-pro"
    assert body["reference_id"] == "voice_abc"
    assert body["prosody"]["speed"] == 1.15
    assert body["text"] == "[whispering] 好舒服～"

    def models_handler(request):
        assert request.url.path == "/model"
        assert request.url.params["self"] == "true"
        assert request.headers["authorization"] == "Bearer fish-test-key"
        return httpx.Response(200, json={
            "total": 2,
            "has_more": False,
            "items": [
                {"_id": "v1", "title": "温柔", "state": "trained", "type": "tts"},
                {"_id": "v2", "title": "训练中", "state": "training", "type": "tts"},
                {"_id": "v3", "title": "魅惑低语", "state": "trained", "type": "tts"},
            ],
        })

    voices = fetch_fish_audio_voices(
        "https://api.fish.audio/v1/tts",
        "fish-test-key",
        transport=httpx.MockTransport(models_handler),
    )
    assert voices == [("v1", "温柔"), ("v3", "魅惑低语")]


def test_fish_audio_model_switcher_in_panel_and_dialog(qt_app, panel):
    from dialogs import TTSEditDialog
    from tts_engine import tts_profile_defaults

    widget, _saved = panel
    fish_profile = {
        **tts_profile_defaults("fish_audio"),
        "name": "Fish Test",
        "api_key": "fish-test",
        "model": "s3-pro",
        "voices": ["v1"],
        "voice": "v1",
        "voice_labels": {"v1": "温柔"},
    }
    widget._current_settings["tts_profiles"].append(fish_profile)
    fish_idx = len(widget._current_settings["tts_profiles"]) - 1
    widget._activate_tts_profile(fish_idx)
    assert widget._tts_fish_model.findData("drama-3") >= 0

    emitted = []
    widget.tts_profile_changed.connect(emitted.append)
    widget._tts_fish_model.setCurrentIndex(widget._tts_fish_model.findData("drama-3"))
    assert widget.get_active_tts_profile()["model"] == "drama-3"
    assert emitted and emitted[-1]["tts_profiles"][fish_idx]["model"] == "drama-3"
    assert not widget._save_timer.isActive()
    widget._tts_save_timer.stop()

    dialog = TTSEditDialog(None, widget.get_active_tts_profile())
    assert dialog._selected_fish_model() == "drama-3"
    dialog._fish_model.setCurrentIndex(dialog._fish_model.findData("s2.1-pro"))
    assert dialog.get_data()["model"] == "s2.1-pro"
    dialog.close()




