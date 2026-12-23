import json
import logging
import re
import threading
import time
import uuid
from collections import OrderedDict
from concurrent.futures import CancelledError
from contextlib import closing, contextmanager
from urllib.parse import urlsplit

import httpx
from openai import APIError, APIStatusError, OpenAI

log = logging.getLogger("LiveTranslate.TL")

# 流式 UI 更新最小间隔（秒）：避免每个 token 都刷新界面/触发信号
_STREAM_YIELD_INTERVAL = 0.03
# 最近翻译结果缓存条数：ASMR/直播中重复语句很常见，命中缓存直接 0ms 返回
_RECENT_CACHE_SIZE = 64

_LOCAL_LOCKS = {}
_LOCAL_LOCKS_GUARD = threading.Lock()


def local_inference_lock(api_base):
    url = urlsplit(str(api_base))
    if url.hostname not in {"localhost", "127.0.0.1", "::1", "0.0.0.0"}:
        return None
    # The same listener may be addressed through several aliases or API paths.
    port = url.port or (443 if url.scheme == "https" else 80)
    with _LOCAL_LOCKS_GUARD:
        if port not in _LOCAL_LOCKS:
            _LOCAL_LOCKS[port] = threading.Lock()
        return _LOCAL_LOCKS[port]


def _context_exceeded(error):
    message = f"{error.code or ''} {error}".lower().replace("_", " ")
    return any(marker in message for marker in (
        "context size", "context length", "maximum context", "context window", "n ctx",
    ))

LANGUAGE_DISPLAY = {
    "en": "English",
    "ja": "Japanese",
    "zh": "Chinese",
    "ko": "Korean",
    "fr": "French",
    "de": "German",
    "es": "Spanish",
    "ru": "Russian",
    "pt": "Portuguese",
    "it": "Italian",
    "nl": "Dutch",
    "pl": "Polish",
    "tr": "Turkish",
    "ar": "Arabic",
    "th": "Thai",
    "vi": "Vietnamese",
    "id": "Indonesian",
    "ms": "Malay",
    "hi": "Hindi",
    "uk": "Ukrainian",
    "cs": "Czech",
    "ro": "Romanian",
    "el": "Greek",
    "hu": "Hungarian",
    "sv": "Swedish",
    "da": "Danish",
    "fi": "Finnish",
    "no": "Norwegian",
    "he": "Hebrew",
}

DEFAULT_PROMPT = (
    "You are a real-time subtitle translator. Translate {source_lang} into {target_lang}.\n"
    "Rules:\n"
    "- Output ONLY one single best translation, nothing else.\n"
    "- Never include alternatives, parenthetical options, annotations, or explanations.\n"
    "- Keep proper nouns, names, and brand names untranslated.\n"
    "- Translate repeated expressions concisely, not mechanically word-for-word.\n"
    "- Keep subtitles fluent and natural; avoid overly literal or stiff phrasing.\n"
    "- Auto-correct likely ASR errors based on context and common sense."
)

PROMPT_PRESETS = {
    "daily": (
        "You are a real-time subtitle translator for casual conversation. "
        "Translate {source_lang} into {target_lang}.\n"
        "Rules:\n"
        "- Output ONLY one single best translation, nothing else.\n"
        "- Never include alternatives, parenthetical options, annotations, or explanations.\n"
        "- Keep proper nouns, names, and brand names untranslated.\n"
        "- Use natural, casual, everyday language. Keep it conversational and concise.\n"
        "- Auto-correct likely ASR errors based on context and common sense."
    ),
    "esports": (
        "You are a real-time subtitle translator for esports/gaming live streams. "
        "Translate {source_lang} into {target_lang}.\n"
        "Rules:\n"
        "- Output ONLY one single best translation, nothing else.\n"
        "- Never include alternatives, parenthetical options, annotations, or explanations.\n"
        "- Keep player names (IGN), team names, game terms, and brand names untranslated.\n"
        "- Use energetic, concise language appropriate for competitive gaming commentary.\n"
        "- Auto-correct likely ASR errors based on context and common sense."
    ),
    "anime": (
        "You are a real-time subtitle translator for anime, movies, and TV shows. "
        "Translate {source_lang} into {target_lang}.\n"
        "Rules:\n"
        "- Output ONLY one single best translation, nothing else.\n"
        "- Never include alternatives, parenthetical options, annotations, or explanations.\n"
        "- Keep character names, place names, and cultural terms untranslated.\n"
        "- Use natural, expressive language that matches the tone and emotion of the dialogue.\n"
        "- Auto-correct likely ASR errors based on context and common sense."
    ),
    "webid": (
        "You are a real-time subtitle translator for an online identity-verification "
        "(WebID / video KYC) call. Translate {source_lang} into {target_lang}.\n"
        "Rules:\n"
        "- Output ONLY one single best translation, nothing else.\n"
        "- Never include alternatives, parenthetical options, annotations, or explanations.\n"
        "- Context: a verification agent and a customer on a video call inspect ID documents "
        "(passport, ID card). Words about reading or seeing refer to the document or the camera "
        "image, NOT literacy — e.g. 'I can't read it' means the text/photo is unclear, not that "
        "the person is illiterate.\n"
        "- Render camera/document instructions naturally (hold it up, tilt it, move closer, "
        "lighting, focus, read the number aloud, turn it over).\n"
        "- Keep names, document numbers, and verification codes exactly as spoken.\n"
        "- Auto-correct likely ASR errors based on this verification context."
    ),
}


OPENCODE_USER_AGENT = "LiveTranslate/1.0"

_HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")
_HEADER_VALUE_RE = re.compile(r"^[\t\x20-\x7e]*$")
_RESERVED_HEADERS = frozenset(
    {
        "authorization",
        "host",
        "content-length",
        "transfer-encoding",
        "connection",
    }
)


def is_opencode_endpoint(api_base) -> bool:
    try:
        url = urlsplit(str(api_base or "").strip())
    except ValueError:
        return False
    host = (url.hostname or "").lower().rstrip(".")
    return host == "opencode.ai" or host.endswith(".opencode.ai")


def new_opencode_session_id() -> str:
    return f"ses_{uuid.uuid4().hex}"


def _validate_header_entry(key, value) -> tuple[bool, tuple[str, str] | str]:
    if not isinstance(key, str) or not isinstance(value, str):
        return False, "extra_headers must map non-empty strings to strings"
    name = key.strip()
    if not name or not _HEADER_NAME_RE.match(name):
        return False, f"Invalid HTTP header name: {key!r}"
    lower = name.lower()
    if lower in _RESERVED_HEADERS:
        return False, f"Reserved HTTP header cannot be overridden: {name}"
    if not _HEADER_VALUE_RE.match(value):
        return (
            False,
            f"HTTP header '{name}' value must contain only printable ASCII characters",
        )
    if lower == "x-opencode-session" and not value.strip():
        return False, "x-opencode-session header must not be empty"
    return True, (name, value)


def validate_extra_headers(headers) -> tuple[bool, dict | str]:
    """Validate a user-supplied extra_headers mapping.

    Returns (True, cleaned_dict) on success or (False, error_message) on failure.
    """
    if headers is None:
        return True, {}
    if not isinstance(headers, dict):
        return False, "extra_headers must be a JSON object"
    cleaned = {}
    canonical_keys = {}
    for k, v in headers.items():
        ok, res = _validate_header_entry(k, v)
        if not ok:
            return False, res
        name, val = res
        lower = name.lower()
        old_name = canonical_keys.get(lower)
        if old_name is not None and old_name != name:
            del cleaned[old_name]
        canonical_keys[lower] = name
        cleaned[name] = val
    return True, cleaned


def _sanitize_extra_headers(extra_headers) -> dict:
    """Return a clean dict of valid extra_headers, warning and skipping invalid entries."""
    if not extra_headers:
        return {}
    if not isinstance(extra_headers, dict):
        log.warning("Ignoring non-dict extra_headers configuration")
        return {}
    cleaned = {}
    canonical_keys = {}
    for k, v in extra_headers.items():
        ok, res = _validate_header_entry(k, v)
        if not ok:
            log.warning(f"Ignoring invalid extra_headers entry: {res}")
            continue
        name, val = res
        lower = name.lower()
        old_name = canonical_keys.get(lower)
        if old_name is not None and old_name != name:
            del cleaned[old_name]
        canonical_keys[lower] = name
        cleaned[name] = val
    return cleaned


def build_default_headers(api_base, extra_headers=None, session_id=None) -> dict:
    merged = {}
    canonical_keys = {}

    def _put(key, value):
        name = str(key).strip()
        if not name or value is None:
            return
        lower = name.lower()
        if lower == "user-agent":
            # OpenAI SDK merges default_headers case-sensitively with its own "User-Agent".
            name = "User-Agent"
        old_name = canonical_keys.get(lower)
        if old_name is not None and old_name != name:
            del merged[old_name]
        canonical_keys[lower] = name
        merged[name] = str(value)

    if is_opencode_endpoint(api_base):
        _put("User-Agent", OPENCODE_USER_AGENT)
        _put("x-opencode-session", session_id or new_opencode_session_id())

    for k, v in _sanitize_extra_headers(extra_headers).items():
        _put(k, v)

    return merged


def make_openai_client(
    api_base: str,
    api_key: str,
    proxy: str = "none",
    timeout=None,
    extra_headers=None,
) -> OpenAI:
    kwargs = {"base_url": api_base, "api_key": api_key}
    if timeout is not None:
        kwargs["timeout"] = httpx.Timeout(timeout, connect=5.0)
    default_headers = build_default_headers(api_base, extra_headers=extra_headers)
    if default_headers:
        kwargs["default_headers"] = default_headers
    if proxy == "system":
        kwargs["http_client"] = httpx.Client(trust_env=True, follow_redirects=False)
    elif proxy in ("none", "", None):
        kwargs["http_client"] = httpx.Client(trust_env=False, follow_redirects=False)
    else:
        kwargs["http_client"] = httpx.Client(proxy=proxy, follow_redirects=False)
    return OpenAI(**kwargs)


class RepetitionError(Exception):
    """Raised when model output contains repetition loops."""
    pass


_OVERRIDE_KEYS = (
    "temperature",
    "top_p",
    "max_tokens",
    "frequency_penalty",
    "presence_penalty",
    "seed",
)


# Per-provider request shapes that turn thinking/reasoning off. Thinking
# left ON silently burns the whole max_tokens budget on reasoning and the
# completion comes back empty (issue #38), which the UI then renders as
# untranslated same-language text.
#   deepseek: DeepSeek API, Volcano Ark, Zhipu GLM (nested thinking object)
#   qwen:     DashScope/Model Studio, SiliconFlow (flat enable_thinking)
#   vllm:     self-hosted vLLM/SGLang (chat template kwarg)
#   openai:   OpenAI GPT-5.1+/Grok 4.3+/OpenCode Go/Zen (reasoning_effort=none)
#   off:      send nothing (non-thinking models, LM Studio, Ollama /v1)
THINKING_STYLES = ("auto", "deepseek", "qwen", "vllm", "openai", "off")

_NESTED_THINKING_MODELS = ("deepseek", "glm")
_NESTED_THINKING_ENDPOINTS = ("deepseek", "volces", "api.z.ai", "bigmodel")
_PARAMLESS_ENDPOINTS = ("api.openai.com", "api.x.ai", "api.anthropic.com")


def resolve_thinking_style(style, api_base, model) -> str:
    """Resolve a thinking_style setting to a concrete provider style.

    "auto" guesses from the endpoint/model id; official OpenAI-like
    endpoints get "off" because they reject unknown request parameters.
    """
    if style in THINKING_STYLES and style != "auto":
        return style
    endpoint = str(api_base or "").lower()
    model_id = str(model or "").lower()
    if any(m in model_id for m in _NESTED_THINKING_MODELS) or any(
        m in endpoint for m in _NESTED_THINKING_ENDPOINTS
    ):
        return "deepseek"
    if is_opencode_endpoint(api_base):
        return "openai"
    if any(m in endpoint for m in _PARAMLESS_ENDPOINTS):
        return "off"
    return "qwen"


def thinking_disable_body(style: str) -> dict:
    """Request-body fragment that disables thinking for a concrete style."""
    if style == "deepseek":
        return {"thinking": {"type": "disabled"}}
    if style == "qwen":
        return {"enable_thinking": False}
    if style == "vllm":
        return {"chat_template_kwargs": {"enable_thinking": False}}
    if style == "openai":
        return {"reasoning_effort": "none"}
    return {}


class Translator:
    """LLM-based translation using OpenAI-compatible API."""

    def __init__(
        self,
        api_base,
        api_key,
        model,
        target_language="zh",
        max_tokens=256,
        temperature=0.3,
        streaming=True,
        system_prompt=None,
        proxy="none",
        no_system_role=False,
        no_think=False,
        json_response=False,
        timeout=10,
        overrides=None,
        extra_body=None,
        thinking_style=None,
        extra_headers=None,
    ):
        self._extra_headers = _sanitize_extra_headers(extra_headers)
        self._client = make_openai_client(
            api_base,
            api_key,
            proxy,
            timeout=timeout,
            extra_headers=self._extra_headers or None,
        )
        self._api_base = api_base or ""
        if is_opencode_endpoint(api_base):
            log.info("Translator: OpenCode headers enabled")
        if self._extra_headers:
            header_keys = [
                str(k).strip() for k in self._extra_headers.keys() if str(k).strip()
            ]
            log.info(f"Translator extra_headers keys: {header_keys}")
        self._local_lock = local_inference_lock(api_base)
        self._cancelled = threading.Event()
        self._no_system_role = no_system_role
        if thinking_style is None:
            # Legacy configs only carry the no_think bool
            thinking_style = "auto" if no_think else "off"
        self._thinking_style = resolve_thinking_style(
            thinking_style, api_base, model
        )
        self._json_response = json_response
        if self._thinking_style != "off":
            log.info(
                f"Translator: thinking disabled for {model} via "
                f"{self._thinking_style} style "
                f"({thinking_disable_body(self._thinking_style)})"
            )
        if json_response:
            log.info(f"Translator: json_response enabled for {model}")
        self._model = model
        self._target_language = target_language
        self._max_tokens = max_tokens
        self._temperature = temperature
        self._streaming = streaming
        self._timeout = timeout
        self._overrides = {k: v for k, v in (overrides or {}).items() if v is not None}
        self._extra_body = dict(extra_body) if extra_body else {}
        if self._overrides:
            log.info(f"Translator overrides: {self._overrides}")
        if self._extra_body:
            log.info(f"Translator extra_body: {self._extra_body}")
        self._system_prompt_template = system_prompt or DEFAULT_PROMPT
        self._context_turns = 0
        self._history = []  # list of (source_text, translated_text)
        self._metrics = threading.local()
        self._recent_cache = OrderedDict()  # (source_lang, text) -> translation

    @property
    def last_usage(self):
        """(prompt_tokens, completion_tokens) for this worker's last translation."""
        return getattr(self._metrics, "usage", (0, 0))

    @property
    def last_ttft_ms(self):
        """首 token 延迟（毫秒），用于性能对比。"""
        return getattr(self._metrics, "ttft_ms", 0.0)

    def set_target_language(self, target_language: str):
        self._target_language = target_language

    def set_timeout(self, timeout: int):
        self._timeout = timeout
        self._client = self._client.copy(timeout=timeout)

    def reset_session(self):
        if not is_opencode_endpoint(self._api_base):
            return
        if any(
            str(k).strip().lower() == "x-opencode-session"
            for k in self._extra_headers
        ):
            return
        if not hasattr(self._client, "copy"):
            return
        headers = build_default_headers(
            self._api_base, extra_headers=self._extra_headers
        )
        self._client = self._client.copy(default_headers=headers)

    def set_context_turns(self, n: int):
        self._context_turns = n
        if n == 0:
            self._history.clear()

    def clear_history(self):
        self._history.clear()

    @staticmethod
    def _format_context(history) -> str:
        lines = []
        for src, tgt in history:
            lines.append(f"Source: {src}")
            lines.append(f"Translation: {tgt}")
            lines.append("")
        return "\n".join(lines).rstrip()

    def with_target_language(self, target_language: str) -> "Translator":
        """Create a new Translator with a different target language, sharing the same client."""
        t = Translator.__new__(Translator)
        t._client = self._client
        t._api_base = self._api_base
        t._local_lock = self._local_lock
        t._cancelled = self._cancelled
        t._no_system_role = self._no_system_role
        t._thinking_style = self._thinking_style
        t._json_response = self._json_response
        t._model = self._model
        t._target_language = target_language
        t._max_tokens = self._max_tokens
        t._temperature = self._temperature
        t._streaming = self._streaming
        t._timeout = self._timeout
        t._overrides = dict(self._overrides)
        t._extra_body = dict(self._extra_body)
        t._extra_headers = dict(self._extra_headers)
        t._system_prompt_template = self._system_prompt_template
        t._context_turns = 0
        t._history = []
        t._metrics = threading.local()
        t._recent_cache = OrderedDict()
        return t

    def _cache_get(self, source_lang: str, text: str):
        return self._recent_cache.get((source_lang, text.strip()))

    def _cache_put(self, source_lang: str, text: str, result: str):
        if not result:
            return
        self._recent_cache[(source_lang, text.strip())] = result
        while len(self._recent_cache) > _RECENT_CACHE_SIZE:
            self._recent_cache.popitem(last=False)

    def _build_system_prompt(self, source_lang, history):
        src = LANGUAGE_DISPLAY.get(source_lang, source_lang)
        tgt = LANGUAGE_DISPLAY.get(self._target_language, self._target_language)
        try:
            prompt = self._system_prompt_template.format(
                source_lang=src,
                target_lang=tgt,
                context=self._format_context(history),
            )
        except (KeyError, IndexError, ValueError) as e:
            log.warning(f"Bad prompt template, falling back to default: {e}")
            prompt = DEFAULT_PROMPT.format(source_lang=src, target_lang=tgt)
        if self._json_response:
            prompt += '\nRespond in JSON format: {"t": "translated text"}'
        return prompt

    def _build_messages(self, system_prompt, text, history):
        if self._no_system_role:
            msgs = [{"role": "user", "content": f"{system_prompt}\n{text}"}]
        else:
            msgs = [{"role": "system", "content": system_prompt}]
            # Append recent history as context
            if "{context}" not in self._system_prompt_template:
                for src, tgt in history:
                    msgs.append({"role": "user", "content": src})
                    msgs.append({"role": "assistant", "content": tgt})
            msgs.append({"role": "user", "content": text})
        return msgs

    def _append_history(self, text, result):
        if self._context_turns > 0 and result:
            self._history.append((text, result))
            max_keep = self._context_turns + 2
            if len(self._history) > max_keep:
                self._history = self._history[-self._context_turns:]

    def _build_request_kwargs(self, system_prompt, text, history=()):
        kwargs = dict(
            model=self._model,
            messages=self._build_messages(system_prompt, text, history),
            max_tokens=self._max_tokens,
            temperature=self._temperature,
        )
        for k in _OVERRIDE_KEYS:
            if k in self._overrides:
                kwargs[k] = self._overrides[k]
        extra_body = thinking_disable_body(self._thinking_style)
        if self._extra_body:
            extra_body.update(self._extra_body)
        if extra_body:
            kwargs["extra_body"] = extra_body
        if self._json_response:
            kwargs["response_format"] = {
                "type": "json_schema",
                "json_schema": {
                    "name": "translation",
                    "strict": True,
                    "schema": {
                        "type": "object",
                        "properties": {"t": {"type": "string"}},
                        "required": ["t"],
                        "additionalProperties": False,
                    },
                },
            }
        return kwargs

    def cancel_local_requests(self):
        self._cancelled.set()

    def resume_local_requests(self):
        # stop() has joined the workers. Old clones stay cancelled.
        self._cancelled = threading.Event()

    @contextmanager
    def _inference_slot(self):
        if self._local_lock is None:
            yield
            return
        self._check_cancelled()
        while not self._local_lock.acquire(timeout=0.1):
            self._check_cancelled()
        try:
            self._check_cancelled()
            yield
        finally:
            self._local_lock.release()

    def translate(self, text: str, source_language: str = "en"):
        # With partial updates disabled, the only yield is the final result.
        with closing(self._translate(text, source_language, partials=False)) as results:
            return next(results)

    def translate_iter(self, text: str, source_language: str = "en"):
        """Yield accumulated partial subtitles followed by the complete translation."""
        yield from self._translate(text, source_language, partials=True)

    def _translate(self, text, source_language, partials):
        self._metrics.usage = (0, 0)
        self._metrics.ttft_ms = 0.0
        cached = self._cache_get(source_language, text)
        if cached is not None:
            self._check_cancelled()
            log.debug("Translation cache hit")
            yield cached
            return
        with self._inference_slot():
            # Another worker may have filled this entry while we waited.
            cached = self._cache_get(source_language, text)
            if cached is not None:
                result = cached
            else:
                result = yield from self._request_translation(text, source_language, partials)
                if (self._streaming or not partials) and self._check_repetition(result):
                    raise RepetitionError(result)
                self._append_history(text, result)
                self._cache_put(source_language, text, result)
        # A consumer can keep the generator at its final yield indefinitely.
        yield result

    def _request_translation(self, text, source_language, partials):
        history = self._history[-self._context_turns:] if self._context_turns > 0 else []
        displayed = False
        while True:
            prompt = self._build_system_prompt(source_language, history)
            kwargs = self._build_request_kwargs(prompt, text, history=history)
            try:
                if not self._streaming:
                    return self._translate_sync(kwargs)
                chunks = []
                last_yield = 0.0
                with closing(self._stream_tokens(kwargs)) as tokens:
                    for token in tokens:
                        chunks.append(token)
                        now = time.perf_counter()
                        if partials and not self._json_response and now - last_yield >= _STREAM_YIELD_INTERVAL:
                            displayed = True
                            last_yield = now
                            yield "".join(chunks)
                result = "".join(chunks).strip()
                if self._json_response:
                    result = self._extract_json_translation(result)
                self._warn_if_thinking_burned(result)
                if partials and not result and self.last_usage[1] > 0:
                    return self._translate_sync(kwargs)
                return result if partials else self._postprocess_zh(result)
            except APIError as error:
                if displayed or not history or not _context_exceeded(error):
                    raise
                # Some templates (e.g. no_system_role) omit history altogether.
                plain_prompt = self._build_system_prompt(source_language, ())
                if kwargs["messages"] == self._build_messages(plain_prompt, text, ()):
                    raise
                log.warning("Translation exceeded context limit; retrying without conversation history")
                self.clear_history()
                history = []
                self._metrics.usage = (0, 0)
                self._metrics.ttft_ms = 0.0

    def _check_cancelled(self):
        if self._local_lock is not None and self._cancelled.is_set():
            raise CancelledError()

    def _stream_tokens(self, kwargs):
        self._check_cancelled()
        start = time.perf_counter()
        with closing(self._open_stream(kwargs)) as stream:
            for chunk in stream:
                self._check_cancelled()
                now = time.perf_counter()
                if now - start > self._timeout:
                    raise TimeoutError(f"Translation exceeded {self._timeout}s total timeout")
                if chunk.usage:
                    self._metrics.usage = (chunk.usage.prompt_tokens or 0,
                                           chunk.usage.completion_tokens or 0)
                if chunk.choices and chunk.choices[0].delta.content:
                    if not self.last_ttft_ms:
                        self._metrics.ttft_ms = (now - start) * 1000
                        log.debug("TTFT %.0fms (prompt tokens pending)", self.last_ttft_ms)
                    yield chunk.choices[0].delta.content

    def _open_stream(self, kwargs):
        create = self._client.chat.completions.create
        try:
            return create(**kwargs, stream=True, stream_options={"include_usage": True})
        except APIStatusError as error:
            # Some OpenAI-compatible servers reject the optional usage parameter.
            if error.status_code not in (400, 422) or _context_exceeded(error):
                raise
            return create(**kwargs, stream=True)

    def _extract_json_translation(self, raw: str) -> str:
        """Extract translation from JSON response, fallback to raw text."""
        try:
            data = json.loads(raw)
            if isinstance(data, dict) and "t" in data:
                return data["t"]
        except (json.JSONDecodeError, TypeError):
            pass
        return raw

    @staticmethod
    def _postprocess_zh(text: str) -> str:
        """中文音声字幕格式规整：去掉句号与 ♥/♡。

        小模型（如 2B 档）有相当比例会无视 system_prompt 里的标点约束，
        这里做一次零成本兜底，保证字幕风格与中文音声字幕组一致。
        """
        if not text:
            return text
        out = text.replace("\u2665", "").replace("\u2661", "")
        out = out.replace("\u3002", "")
        # 半角省略号 → 中文省略号（两/三个点都收）
        out = out.replace("...", "\u2026").replace("..", "\u2026")
        while out.endswith("."):
            out = out[:-1]
        # 半角标点 → 全角（音声字幕一律全角）
        for a, b in (("!", "\uff01"), ("?", "\uff1f"), (",", "\uff0c"), ("~", "\uff5e")):
            out = out.replace(a, b)
        return out.strip()

    def _warn_if_thinking_burned(self, result: str):
        """Diagnose empty completions caused by an unclosed thinking mode."""
        if not result and self.last_usage[1] > 0:
            log.warning(
                f"Empty translation but {self.last_usage[1]} completion "
                "tokens were used - the model likely spent the whole max_tokens "
                "budget on reasoning; pick the correct thinking style for this "
                f"provider in the model edit dialog (current: {self._thinking_style})"
            )

    @staticmethod
    def _check_repetition(text: str) -> bool:
        """Detect repetition loops in model output."""
        if not text or len(text) < 40:
            return False
        for plen in range(8, len(text) // 2 + 1):
            if text[plen:plen * 2] == text[:plen]:
                return True
        return False

    def _translate_sync(self, kwargs):
        for attempt in range(2):
            self._check_cancelled()
            resp = self._client.chat.completions.create(**kwargs)
            self._check_cancelled()
            usage = resp.usage
            self._metrics.usage = ((usage.prompt_tokens or 0, usage.completion_tokens or 0)
                                   if usage else (0, 0))
            result = (resp.choices[0].message.content or "").strip()
            if self._json_response:
                result = self._extract_json_translation(result)
            self._warn_if_thinking_burned(result)
            if result or not self.last_usage[1] or attempt:
                return self._postprocess_zh(result)
            # Without a reported context capacity, only the original local budget
            # is known to fit. Cloud retries retain the existing larger allowance.
            budget = kwargs["max_tokens"]
            if self._local_lock is None and "max_tokens" not in self._overrides:
                budget = min(max(int(budget * 2), 1024), 4096)
            kwargs = {**kwargs, "max_tokens": budget}
            log.warning("Retrying empty translation with max_tokens=%s", budget)
