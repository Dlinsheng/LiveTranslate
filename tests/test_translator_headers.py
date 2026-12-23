import inspect
import re

import httpx
import pytest

import translator as translator_module
from translator import (
    OPENCODE_USER_AGENT,
    Translator,
    build_default_headers,
    is_opencode_endpoint,
    make_openai_client,
    validate_extra_headers,
)

OPENCODE_BASE = "https://opencode.ai/inference/go/openai/v1/"
DEEPSEEK_BASE = "https://api.deepseek.com/v1"
LOCAL_BASE = "http://127.0.0.1:1234/v1"
SESSION_RE = re.compile(r"^ses_[0-9a-f]{32}$")


def _completion_response():
    return httpx.Response(
        200,
        json={
            "id": "chatcmpl-test",
            "object": "chat.completion",
            "created": 0,
            "model": "test-model",
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": "ok"},
                    "finish_reason": "stop",
                }
            ],
            "usage": {"prompt_tokens": 5, "completion_tokens": 1, "total_tokens": 6},
        },
    )


@pytest.fixture
def capture_requests(monkeypatch):
    captured = []
    clients = []

    def _transport_handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return _completion_response()

    real_openai = translator_module.OpenAI

    def _make_openai(*args, **kwargs):
        orig_client = kwargs.get("http_client")
        follow_redirects = (
            orig_client.follow_redirects if orig_client is not None else False
        )
        if orig_client is not None:
            orig_client.close()
        kwargs["http_client"] = httpx.Client(
            transport=httpx.MockTransport(_transport_handler),
            follow_redirects=follow_redirects,
        )
        client = real_openai(*args, **kwargs)
        clients.append(client)
        return client

    monkeypatch.setattr(translator_module, "OpenAI", _make_openai)
    yield captured
    for client in clients:
        client.close()


@pytest.fixture
def qt_app():
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("QT_QPA_PLATFORM", "offscreen")
        import main  # noqa: F401 — import torch before Qt on Windows.
        from PyQt6.QtWidgets import QApplication

        app = QApplication.instance() or QApplication([])
        yield app


# ── endpoint detection ──


@pytest.mark.parametrize(
    "api_base",
    [
        "https://opencode.ai/inference/go/openai/v1/",
        "https://opencode.ai/zen/go/v1",
        "https://opencode.ai/zen/v1",
        "https://api.opencode.ai/v1",
        "https://OPENCODE.AI/inference/go/openai/v1",
    ],
)
def test_is_opencode_endpoint_matches(api_base):
    assert is_opencode_endpoint(api_base) is True


@pytest.mark.parametrize(
    "api_base",
    [
        "https://api.deepseek.com/v1",
        "http://127.0.0.1:1234/v1",
        "https://api.openai.com/v1",
        "https://fakeopencode.ai/v1",
        "https://opencode.ai.example.com/v1",
        "",
        None,
    ],
)
def test_is_opencode_endpoint_rejects_others(api_base):
    assert is_opencode_endpoint(api_base) is False


def test_build_default_headers_returns_empty_for_non_opencode():
    assert build_default_headers(DEEPSEEK_BASE) == {}
    assert build_default_headers(LOCAL_BASE, extra_headers={}) == {}


# ── wire-level headers ──


def test_opencode_requests_include_stable_session_and_user_agent(capture_requests):
    t1 = Translator(OPENCODE_BASE, "test-key", "test-model", streaming=False)
    t2 = Translator(OPENCODE_BASE, "test-key", "test-model", streaming=False)

    assert t1.translate("first") == "ok"
    assert t1.translate("second") == "ok"
    assert t2.translate("other") == "ok"

    assert len(capture_requests) == 3
    h1, h2, h3 = [req.headers for req in capture_requests]

    assert h1.get("user-agent") == OPENCODE_USER_AGENT
    assert h2.get("user-agent") == OPENCODE_USER_AGENT
    assert h3.get("user-agent") == OPENCODE_USER_AGENT

    s1 = h1.get("x-opencode-session")
    s2 = h2.get("x-opencode-session")
    s3 = h3.get("x-opencode-session")
    assert SESSION_RE.match(s1)
    assert s1 == s2
    assert SESSION_RE.match(s3)
    assert s3 != s1


@pytest.mark.parametrize("api_base", [DEEPSEEK_BASE, LOCAL_BASE])
def test_non_opencode_requests_have_no_opencode_headers(capture_requests, api_base):
    translator = Translator(api_base, "test-key", "test-model", streaming=False)

    assert translator.translate("hello") == "ok"

    assert len(capture_requests) == 1
    headers = capture_requests[0].headers
    assert "x-opencode-session" not in headers
    assert headers.get("user-agent")
    assert headers.get("user-agent") != OPENCODE_USER_AGENT


def test_set_timeout_and_clone_preserve_opencode_headers(capture_requests):
    translator = Translator(OPENCODE_BASE, "test-key", "test-model", streaming=False)
    translator.set_timeout(20)
    clone = translator.with_target_language("ja")

    assert translator.translate("one") == "ok"
    assert clone.translate("two") == "ok"

    assert len(capture_requests) == 2
    first_headers, second_headers = [req.headers for req in capture_requests]
    assert first_headers.get("user-agent") == OPENCODE_USER_AGENT
    assert second_headers.get("user-agent") == OPENCODE_USER_AGENT
    assert SESSION_RE.match(first_headers.get("x-opencode-session", ""))
    assert first_headers.get("x-opencode-session") == second_headers.get(
        "x-opencode-session"
    )


def test_reset_session_rotates_opencode_session_only_when_not_pinned(capture_requests):
    dynamic = Translator(OPENCODE_BASE, "test-key", "test-model", streaming=False)
    assert dynamic.translate("before") == "ok"
    dynamic.reset_session()
    assert dynamic.translate("after") == "ok"

    before_sid = capture_requests[0].headers.get("x-opencode-session")
    after_sid = capture_requests[1].headers.get("x-opencode-session")
    assert SESSION_RE.match(before_sid)
    assert SESSION_RE.match(after_sid)
    assert before_sid != after_sid
    assert capture_requests[1].headers.get("user-agent") == OPENCODE_USER_AGENT

    pinned = Translator(
        OPENCODE_BASE,
        "test-key",
        "test-model",
        streaming=False,
        extra_headers={"x-opencode-session": "ses_pinned_value"},
    )
    assert pinned.translate("p1") == "ok"
    pinned.reset_session()
    assert pinned.translate("p2") == "ok"
    assert capture_requests[2].headers.get("x-opencode-session") == "ses_pinned_value"
    assert capture_requests[3].headers.get("x-opencode-session") == "ses_pinned_value"

    other = Translator(DEEPSEEK_BASE, "test-key", "test-model", streaming=False)
    client_before = other._client
    other.reset_session()
    assert other._client is client_before


def test_extra_headers_override_case_insensitively_without_duplicates(capture_requests):
    translator = Translator(
        OPENCODE_BASE,
        "test-key",
        "test-model",
        streaming=False,
        extra_headers={
            "user-agent": "CustomAgent/2.0",
            "X-OpenCode-Session": "ses_custom_123",
            "X-Custom-Header": "custom-value",
        },
    )

    assert translator.translate("hi") == "ok"

    req = capture_requests[0]
    assert req.headers.get_list("user-agent") == ["CustomAgent/2.0"]
    assert req.headers.get_list("x-opencode-session") == ["ses_custom_123"]
    assert req.headers.get_list("x-custom-header") == ["custom-value"]


# ── ModelEditDialog round-trip ──


def test_model_edit_dialog_extra_headers_round_trip(qt_app):
    from dialogs import ModelEditDialog

    empty_dlg = ModelEditDialog(
        model_data={
            "name": "m1",
            "api_base": OPENCODE_BASE,
            "api_key": "k",
            "model": "test-model",
        }
    )
    assert "extra_headers" not in empty_dlg.get_data()

    headers = {"User-Agent": "MyClient/1.0", "X-Test": "abc"}
    dlg = ModelEditDialog(
        model_data={
            "name": "m2",
            "api_base": OPENCODE_BASE,
            "api_key": "k",
            "model": "test-model",
            "extra_headers": headers,
        }
    )
    assert dlg.get_data()["extra_headers"] == headers

    reloaded = ModelEditDialog(model_data=dlg.get_data())
    assert reloaded.get_data()["extra_headers"] == headers


@pytest.mark.parametrize(
    "raw",
    [
        "not json",
        '["a", "b"]',
        '{"X-Num": 123}',
        '{"   ": "value"}',
        '{"X-Null": null}',
        '{"Bad Header": "abc"}',
        '{"X-Test": "a\\nb"}',
        '{"X-Test": "a\\rb"}',
        '{"X-Test": "中文"}',
        '{"X-OpenCode-Session": ""}',
        '{"x-opencode-session": "   "}',
        '{"authorization": "Bearer leaked"}',
        '{"Authorization": "Bearer leaked"}',
        '{"Host": "evil.example"}',
        '{"Content-Length": "10"}',
    ],
)
def test_model_edit_dialog_rejects_invalid_extra_headers(qt_app, raw):
    from dialogs import ModelEditDialog

    dlg = ModelEditDialog()
    dlg._adv_extra_headers.setPlainText(raw)
    ok, _ = dlg._parse_extra_headers()
    assert ok is False


# ── security, validation, and config propagation ──


@pytest.mark.parametrize("proxy", ["system", "none", "http://127.0.0.1:8888"])
def test_make_openai_client_disables_redirects_for_all_proxy_modes(proxy):
    client = make_openai_client(
        "https://origin.example/v1",
        "test-key",
        proxy=proxy,
        extra_headers={"X-Api-Key": "secret-val"},
    )
    try:
        assert client._client.follow_redirects is False
    finally:
        client.close()


@pytest.mark.parametrize("status_code", [307, 308])
def test_system_proxy_does_not_leak_custom_headers_on_cross_origin_redirect(
    status_code,
):
    seen_hosts = []

    def _redirect_handler(request: httpx.Request) -> httpx.Response:
        seen_hosts.append(request.url.host)
        if request.url.host == "origin.example":
            return httpx.Response(
                status_code,
                headers={"Location": "https://other.example/v1/chat/completions"},
            )
        return _completion_response()

    client = make_openai_client(
        "https://origin.example/v1",
        "test-key",
        proxy="system",
        extra_headers={"X-Api-Key": "secret-val", "x-opencode-session": "ses_123"},
    )
    orig_http = client._client
    follow_redirects = orig_http.follow_redirects
    orig_http.close()
    client._client = httpx.Client(
        transport=httpx.MockTransport(_redirect_handler),
        follow_redirects=follow_redirects,
    )
    try:
        with pytest.raises(Exception):
            client.chat.completions.create(
                model="test-model",
                messages=[{"role": "user", "content": "hi"}],
            )
    finally:
        client.close()

    assert seen_hosts == ["origin.example"]


def test_reserved_and_invalid_extra_headers_sanitized_in_runtime(capture_requests):
    t = Translator(
        OPENCODE_BASE,
        "real-key",
        "test-model",
        streaming=False,
        extra_headers={
            "authorization": "Bearer duplicate",
            "Bad Header": "abc",
            "X-Newline": "a\nb",
            "X-NonAscii": "中文",
            "x-opencode-session": "   ",
            "X-Valid": "ok",
        },
    )
    assert t.translate("hello") == "ok"
    assert len(capture_requests) == 1
    headers = capture_requests[0].headers
    assert headers.get_list("authorization") == ["Bearer real-key"]
    assert "bad header" not in headers
    assert "x-newline" not in headers
    assert "x-nonascii" not in headers
    assert headers.get("x-valid") == "ok"
    sid_before = headers.get("x-opencode-session")
    assert SESSION_RE.match(sid_before)

    # Empty/invalid x-opencode-session must not block reset_session()
    t.reset_session()
    assert t.translate("again") == "ok"
    sid_after = capture_requests[1].headers.get("x-opencode-session")
    assert SESSION_RE.match(sid_after)
    assert sid_after != sid_before


def test_malformed_non_dict_extra_headers_does_not_crash_translator(capture_requests):
    for bad in ("not-a-dict", ["a", "b"], 123):
        t = Translator(
            DEEPSEEK_BASE,
            "test-key",
            "test-model",
            streaming=False,
            extra_headers=bad,
        )
        assert t._extra_headers == {}
        assert t.translate("hi") == "ok"


def test_validate_extra_headers_deduplicates_case_insensitively():
    ok, cleaned = validate_extra_headers({"x-custom": "first", "X-Custom": "second"})
    assert ok is True
    assert cleaned == {"X-Custom": "second"}


def test_translator_init_keeps_thinking_style_before_extra_headers():
    params = list(inspect.signature(Translator.__init__).parameters)
    assert params.index("thinking_style") < params.index("extra_headers")


def test_control_panel_preserves_config_extra_headers_and_deep_copies_dup(
    qt_app, monkeypatch
):
    import audio_capture
    import control_panel

    monkeypatch.setattr(audio_capture, "list_output_devices", lambda: [])
    monkeypatch.setattr(audio_capture, "list_input_devices", lambda: [])
    monkeypatch.setattr(control_panel, "_load_saved_settings", lambda: None)
    monkeypatch.setattr(control_panel, "_save_settings", lambda _s: None)

    cfg = {
        "asr": {
            "vad_threshold": 0.05,
            "min_speech_duration": 1.0,
            "max_speech_duration": 10.0,
        },
        "translation": {
            "api_base": OPENCODE_BASE,
            "api_key": "k",
            "model": "kimi-k3",
            "extra_headers": {"X-Trace": "from-config"},
        },
        "tts": {},
        "subtitle": {},
    }

    # Case 1: no saved settings at all
    p1 = control_panel.ControlPanel(cfg, saved_settings=None)
    try:
        assert p1.get_active_model()["extra_headers"] == {"X-Trace": "from-config"}
        p1._model_list.setCurrentRow(0)
        p1._dup_model()
        models = p1.get_settings()["models"]
        assert len(models) == 2
        assert models[1]["extra_headers"] == {"X-Trace": "from-config"}
        assert models[1]["extra_headers"] is not models[0]["extra_headers"]
    finally:
        p1._save_timer.stop()
        p1.close()

    # Case 2: saved settings present without "models" key
    p2 = control_panel.ControlPanel(cfg, saved_settings={"hub": "ms"})
    try:
        assert p2.get_active_model()["extra_headers"] == {"X-Trace": "from-config"}
    finally:
        p2._save_timer.stop()
        p2.close()


def test_benchmark_closes_client_and_handles_none_content(monkeypatch):
    import benchmark

    closed = []

    class _FakeResp:
        choices = [type("C", (), {"message": type("M", (), {"content": None})()})()]

    class _FakeCompletions:
        def create(self, **kwargs):
            if kwargs.get("stream"):
                raise RuntimeError("stream unsupported")
            return _FakeResp()

    class _FakeClient:
        chat = type("Chat", (), {"completions": _FakeCompletions()})()

        def close(self):
            closed.append(True)

    monkeypatch.setattr(benchmark, "make_openai_client", lambda *a, **kw: _FakeClient())

    lines = []
    done = []

    def _cb(msg):
        lines.append(msg)
        if msg == "__DONE__":
            done.append(True)

    benchmark.run_benchmark(
        [{"name": "m1", "api_base": "https://example.com/v1", "api_key": "k", "model": "m"}],
        "en",
        "zh",
        5,
        "Translate",
        _cb,
    )

    import time

    deadline = time.time() + 5.0
    while not done and time.time() < deadline:
        time.sleep(0.02)

    assert done
    assert closed == [True]
    assert not any("FAILED:" in line for line in lines)


def test_translate_extra_langs_uses_passed_translator_snapshot():
    from concurrent.futures import ThreadPoolExecutor
    import main as main_module

    class _FakeTranslator:
        def __init__(self, tag):
            self.tag = tag

        def with_target_language(self, lang):
            return self

        def translate(self, text, source_lang):
            return f"{self.tag}:{text}"

    app = main_module.LiveTranslateApp.__new__(main_module.LiveTranslateApp)
    app._translator = _FakeTranslator("new")
    app._extra_tl_executor = ThreadPoolExecutor(max_workers=2)
    try:
        tl_dict = {}
        main_module.LiveTranslateApp._translate_extra_langs(
            app, "hello", "en", ["ja"], tl_dict, translator=_FakeTranslator("primary")
        )
        assert tl_dict == {"ja": "primary:hello"}
    finally:
        app._extra_tl_executor.shutdown(wait=True)
