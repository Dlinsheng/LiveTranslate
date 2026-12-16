import json
import threading
from concurrent.futures import CancelledError, ThreadPoolExecutor
from contextlib import closing
from unittest.mock import Mock

import httpx
import pytest
from openai import APIError, BadRequestError, OpenAI

import translator as translator_module
from translator import Translator


LOCAL = "http://127.0.0.1:1234/v1"
CLOUD = "https://api.deepseek.com/v1"
OVERFLOW = {"error": {"message": "Engine protocol predict stream returned an error: "
                                 '{"code":500,"message":"Context size has been exceeded."}'}}


def token(text):
    return {"choices": [{"delta": {"content": text}}]}


class EventStream(httpx.SyncByteStream):
    def __init__(self, events, on_close):
        self.events = events
        self.on_close = on_close

    def __iter__(self):
        for event in self.events:
            yield f"data: {json.dumps(event)}\n\n".encode()
        yield b"data: [DONE]\n\n"

    def close(self):
        self.on_close()


def stream(*events, on_close=lambda: None):
    return httpx.Response(200, headers={"Content-Type": "text/event-stream"},
                          stream=EventStream(events, on_close))


def completion(text):
    return httpx.Response(200, json={
        "choices": [{"message": {"content": text}}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
    })


@pytest.fixture
def make_translator(monkeypatch):
    clients = []

    def make(handler, base=LOCAL, **kwargs):
        def make_client(api_base, *args, **options):
            transport = httpx.MockTransport(lambda req: handler(json.loads(req.content)))
            client = OpenAI(base_url=api_base, api_key="test-key", max_retries=0,
                            http_client=httpx.Client(transport=transport))
            clients.append(client)
            return client

        monkeypatch.setattr(translator_module, "make_openai_client", make_client)
        return Translator(base, "test-key", "test-model", **kwargs)

    yield make
    for client in clients:
        client.close()


@pytest.mark.parametrize("base,second_base,parallel", [
    (LOCAL, None, False),
    ("http://localhost:11434/v1", None, False),
    ("http://[::1]:1234/v1", None, False),
    ("http://0.0.0.0:1234/v1", None, False),
    (LOCAL, "http://localhost:1234/v1", False),
    (LOCAL, "http://localhost:11434/v1", True),
    (CLOUD, None, True),
    ("https://localhost.example.org/v1", None, True),
])
def test_inflight_requests(make_translator, base, second_base, parallel):
    active = peak = 0
    guard = threading.Lock()
    worker_started = threading.Event()
    second_request = threading.Event()

    def finished():
        nonlocal active
        with guard:
            active -= 1

    def handle(body):
        nonlocal active, peak
        with guard:
            active += 1
            peak = max(peak, active)
        if body["messages"][-1]["content"] == "second":
            second_request.set()
        if body.get("stream"):
            return stream(token("ok"), on_close=finished)
        finished()
        return completion("ok")

    first = make_translator(handle, base)
    second = (make_translator(handle, second_base, streaming=False) if second_base
              else first.with_target_language("fr"))

    def translate_second():
        worker_started.set()
        return second.translate("second")

    with ThreadPoolExecutor(1) as pool:
        try:
            with closing(first.translate_iter("first")) as subtitles:
                assert next(subtitles) == "ok"  # Stream remains in flight.
                future = pool.submit(translate_second)
                assert worker_started.wait(2)
                assert second_request.wait(2 if parallel else 0.15) == parallel
                assert list(subtitles) == ["ok"]
            assert future.result(timeout=2) == "ok"
        finally:
            second.cancel_local_requests()
    assert (peak, active) == (2 if parallel else 1, 0)


@pytest.mark.parametrize("exit_mode", ["break", "close", "stream_error", "cancel"])
def test_abandoned_stream_releases_local_slot(make_translator, exit_mode):
    closed = threading.Event()

    def handle(body):
        if body["messages"][-1]["content"] == "next":
            return stream(token("done"))
        return stream(token("partial"), OVERFLOW if exit_mode == "stream_error" else token("more"),
                      on_close=closed.set)

    tl = make_translator(handle)
    tl.set_context_turns(1)
    tl._history.append(("old", "old result"))
    if exit_mode == "break":
        for part in tl.translate_iter("first"):
            assert part == "partial"
            break
    else:
        with closing(tl.translate_iter("first")) as subtitles:
            assert next(subtitles) == "partial"
            if exit_mode == "stream_error":
                with pytest.raises(APIError, match="Context size"):
                    next(subtitles)
                assert tl._history == [("old", "old result")]
            elif exit_mode == "cancel":
                tl.cancel_local_requests()
                with pytest.raises(CancelledError):
                    next(subtitles)
                tl.resume_local_requests()
    assert closed.is_set()
    assert tl._local_lock.acquire(blocking=False)
    tl._local_lock.release()
    assert tl.translate("next") == "done"


def test_cancel_waiters_and_replace_translator(make_translator):
    handle = Mock(side_effect=lambda body: stream(token("ok")))
    old = make_translator(handle)
    clone = old.with_target_language("ja")
    with closing(old.translate_iter("first")) as active:
        assert next(active) == "ok"
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(clone.translate, "queued")
            old.cancel_local_requests()
            with pytest.raises(CancelledError):
                future.result(timeout=2)
        replacement = make_translator(handle)
        replacement.set_context_turns(2)
        assert handle.call_count == 1
    assert replacement.translate("new model") == "ok"


@pytest.mark.parametrize("streaming,method,template,single_role", [
    (True, "translate_iter", "Translate", False),
    (True, "translate", "Translate {context}", False),
    (False, "translate", "Translate", False),
    (False, "translate_iter", "Translate {context}", True),
])
def test_history_overflow_retries_without_history(make_translator, streaming, method, template, single_role):
    calls = []

    def handle(body):
        calls.append(body)
        if len(calls) == 2:
            if streaming:
                return stream(OVERFLOW)
            return httpx.Response(400, json={"error": {"message": "maximum context length exceeded"}})
        return stream(token("ok")) if streaming else completion("ok")

    tl = make_translator(handle, streaming=streaming, system_prompt=template, no_system_role=single_role)
    tl.set_context_turns(2)
    assert tl.translate("old sentence") == "ok"
    result = getattr(tl, method)("current")
    assert (list(result)[-1] if method == "translate_iter" else result) == "ok"
    assert len(calls) == 3
    assert "old sentence" in str(calls[1]["messages"])
    assert "old sentence" not in str(calls[2]["messages"])
    assert "current" in str(calls[2]["messages"])
    assert tl._history == [("current", "ok")]
    assert tl.translate("following") == "ok"
    assert "current" in str(calls[-1]["messages"])
    assert "old sentence" not in str(calls[-1]["messages"])


@pytest.mark.parametrize("history,omit_history,expected", [(False, False, 1), (True, True, 1), (True, False, 2)])
def test_permanent_context_error_has_bounded_retries(make_translator, history, omit_history, expected):
    def fail(body):
        return httpx.Response(400, json={"error": {"message": "input exceeds n_ctx"}})

    handle = Mock(side_effect=fail)
    tl = make_translator(handle, no_system_role=omit_history)
    tl.set_context_turns(1)
    if history:
        tl._history.append(("previous", "translation"))
    with pytest.raises(BadRequestError, match="n_ctx"):
        tl.translate("current")
    assert handle.call_count == expected


@pytest.mark.parametrize("base,overrides,budgets", [
    (LOCAL, {}, [256, 256, 256]),
    (LOCAL, {"max_tokens": 320}, [320, 320, 320]),
    (CLOUD, {}, [256, 1024, 256]),
    (CLOUD, {"max_tokens": 320}, [320, 320, 320]),
])
def test_empty_retry_budget_is_request_local(make_translator, base, overrides, budgets):
    handle = Mock(side_effect=[completion(""), completion("ok"), completion("ok")])
    tl = make_translator(handle, base, streaming=False, overrides=overrides)
    assert tl.translate("first") == tl.translate("second") == "ok"
    assert [call.args[0]["max_tokens"] for call in handle.call_args_list] == budgets


def test_cache_hit_during_inflight_stream(make_translator):
    tl = make_translator(lambda body: stream(token("ok")))
    assert tl.translate("cached") == "ok"
    with closing(tl.translate_iter("in flight")) as active:
        assert next(active) == "ok"
        with ThreadPoolExecutor(1) as pool:
            try:
                assert pool.submit(tl.translate, "cached").result(timeout=2) == "ok"
            finally:
                tl.cancel_local_requests()


@pytest.mark.parametrize("extra", [True, False])
@pytest.mark.parametrize("server_error", [True, False])
def test_translation_error_logging(extra, server_error, caplog):
    from main import LiveTranslateApp

    app = Mock()
    error = (APIError("in-stream server error", httpx.Request("POST", LOCAL), body=None)
             if server_error else ValueError("application bug"))
    if extra:
        app._translator.with_target_language.return_value.translate.side_effect = error
        with ThreadPoolExecutor(1) as app._extra_tl_executor:
            LiveTranslateApp._translate_extra_langs(app, "text", "en", ["fr"], {})
    else:
        app._translator.translate_iter.side_effect = error
        LiveTranslateApp._translate_async(app, 1, "text", "en")
        app._transcript.finalize_no_translation.assert_called_once_with(1)
    records = [r for r in caplog.records if str(error) in r.getMessage()]
    assert len(records) == 1
    assert records[0].levelname == ("WARNING" if server_error else "ERROR")
    assert bool(records[0].exc_info) != server_error
