"""Streaming TTS providers and bounded, cancellable WASAPI playback."""

from abc import ABC, abstractmethod
from collections import deque
from collections.abc import Callable, Iterator
from dataclasses import dataclass
import io
import json
import logging
import queue
import socket
import struct
import threading
import time
from urllib.parse import urlsplit

import httpx
import numpy as np
import soundfile as sf


log = logging.getLogger("LiveTranslate.TTS")
_MAX_AUDIO_BYTES = 64 * 1024 * 1024
_QUEUE_LIMITS = {"drop_oldest": 2, "interrupt": 1, "keep_all": 16}


@dataclass(frozen=True)
class AudioChunk:
    pcm: np.ndarray
    sample_rate: int
    channels: int = 1


class _PlaybackCancel(threading.Event):
    """Wake a synchronous httpx body read when a playback job is cancelled."""

    def __init__(self):
        super().__init__()
        self._socket_lock = threading.Lock()
        self._socket = None

    def attach(self, response):
        network = response.extensions.get("network_stream")
        with self._socket_lock:
            self._socket = network.get_extra_info("socket") if network else None
            if self.is_set():
                self._shutdown()

    def detach(self):
        with self._socket_lock:
            self._socket = None

    def set(self):
        super().set()
        with self._socket_lock:
            self._shutdown()

    def _shutdown(self):
        if self._socket is not None:
            try:
                self._socket.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


class BaseTTSProvider(ABC):
    provider_type: str
    display_name: str
    default_voices: list[tuple[str, str]]
    default_base: str
    default_model = ""
    speed_on_client = False

    @abstractmethod
    def synthesize_stream(self, text: str, voice: str, speed: float,
                          cancel_event: threading.Event) -> Iterator[AudioChunk]:
        """Yield interleaved, normalized float32 or signed int16 audio."""

    def close(self):
        """Release provider resources."""


def _audio_bytes(parts, rate, channels, dtype="<i2", remaining=None):
    """Reassemble sample frames split across HTTP packets."""
    frame_bytes = channels * np.dtype(dtype).itemsize
    carry = b""
    for part in parts:
        if remaining is not None:
            part = part[:remaining]
            remaining -= len(part)
        data = carry + part
        aligned = len(data) - len(data) % frame_bytes
        if aligned:
            pcm = np.frombuffer(data[:aligned], dtype=dtype)
            if dtype == "u1":
                pcm = (pcm.astype(np.float32) - 128) / 128
            elif dtype == "<i4":
                pcm = pcm.astype(np.float32) / np.float32(2147483648)
            yield AudioChunk(pcm, rate, channels)
        carry = data[aligned:]
        if remaining == 0:
            break
    if carry or remaining:
        raise ValueError("Incomplete TTS audio frame or WAV body")


def _decode_container(parts):
    audio = io.BytesIO()
    for part in parts:
        if audio.tell() + len(part) > _MAX_AUDIO_BYTES:
            raise ValueError("TTS audio container exceeds 64 MiB")
        audio.write(part)
    audio.seek(0)
    with sf.SoundFile(audio) as source:
        for pcm in source.blocks(blocksize=2048, dtype="float32"):
            yield AudioChunk(pcm, source.samplerate, source.channels)


def _decode_wav(parts):
    # Parse the header incrementally. WAV with an unknown data length is common
    # on streaming endpoints. libsndfile handles other container encodings.
    header = bytearray()
    offset = 12
    audio_format = None
    for part in parts:
        header.extend(part)
        if len(header) < 12:
            continue
        if header[:4] != b"RIFF" or header[8:12] != b"WAVE":
            break
        while len(header) >= offset + 8:
            kind, size = struct.unpack_from("<4sI", header, offset)
            start = offset + 8
            if kind == b"data" and audio_format:
                encoding, channels, rate, bits = audio_format
                dtype = {(1, 8): "u1", (1, 16): "<i2", (1, 32): "<i4",
                         (3, 32): "<f4"}.get((encoding, bits))
                if dtype is None:
                    yield from _decode_container(_with_prefix(bytes(header), parts))
                    return
                if not 1 <= channels <= 32 or not 1000 <= rate <= 384000:
                    raise ValueError("Invalid WAV audio format")
                length = None if size in (0, 0x7FFFFFFF, 0xFFFFFFFF) else size
                yield from _audio_bytes(_with_prefix(bytes(header[start:]), parts),
                                        rate, channels, dtype, length)
                return
            offset = start + size + (size % 2)
            if len(header) < offset:
                offset = start - 8
                break
            if kind == b"fmt " and size >= 16:
                encoding, channels, rate, _, _, bits = struct.unpack_from(
                    "<HHIIHH", header, start
                )
                audio_format = encoding, channels, rate, bits
        if len(header) >= 65536:
            break
    yield from _decode_container(_with_prefix(bytes(header), parts))


def _with_prefix(prefix, parts):
    yield prefix
    yield from parts


def _endpoint(base, suffix):
    url = httpx.URL(base)
    path = url.path.rstrip("/")
    return url.copy_with(path=path if path.endswith(suffix) else path + suffix)


class _HTTPProvider(BaseTTSProvider):
    def __init__(self, profile: dict, *, transport=None):
        self.profile = profile
        proxy = profile.get("proxy", "none")
        self.client = httpx.Client(
            timeout=profile.get("timeout", 15),
            trust_env=proxy == "system",
            proxy=proxy if proxy not in ("none", "system", "") else None,
            transport=transport,
        )

    def close(self):
        self.client.close()

    def _stream(self, method, url, body, audio_format, cancel_event, *, extra_headers=None):
        if cancel_event.is_set():
            return
        headers = {"Content-Type": "application/json"}
        if key := self.profile.get("api_key"):
            headers["Authorization"] = f"Bearer {key}"
        if extra_headers:
            headers.update(extra_headers)
        if method == "GET":
            params = {key: json.dumps(value, ensure_ascii=False)
                      if isinstance(value, (dict, list)) else value
                      for key, value in body.items()}
            # Keep fixed query options from the endpoint alongside request fields.
            url = httpx.URL(url).copy_merge_params(params)
            request = {}
        else:
            request = {"json": body}
        with self.client.stream(method, url, headers=headers, **request) as response:
            response.raise_for_status()
            content_type = response.headers.get("content-type", "").split(";")[0].lower()
            if content_type.startswith("text/") or "json" in content_type:
                raise ValueError("TTS endpoint returned text instead of audio")
            attached = isinstance(cancel_event, _PlaybackCancel)
            if attached:
                cancel_event.attach(response)
            try:
                parts = self._response_parts(response, cancel_event)
                rate = self.profile.get("pcm_sample_rate", 24000)
                channels = self.profile.get("pcm_channels", 1)
                if audio_format == "auto":
                    audio_format, parts = self._detect_format(parts, content_type)
                if audio_format == "wav":
                    chunks = _decode_wav(parts)
                elif audio_format == "pcm":
                    chunks = _audio_bytes(parts, rate, channels)
                else:
                    chunks = _decode_container(parts)
                for chunk in chunks:
                    if cancel_event.is_set():
                        return
                    yield chunk
            except (ValueError, httpx.TransportError):
                if not cancel_event.is_set():
                    raise
            finally:
                if attached:
                    cancel_event.detach()

    @staticmethod
    def _response_parts(response, cancel_event):
        packets = response.iter_bytes()
        while not cancel_event.is_set():
            part = next(packets, None)
            if part is None or cancel_event.is_set():
                return
            yield part

    @staticmethod
    def _detect_format(parts, content_type):
        prefix = bytearray()
        for part in parts:
            prefix.extend(part)
            if len(prefix) >= 12:
                break
        if prefix[:4] in (b"RIFF", b"RF64", b"RIFX") and prefix[8:12] == b"WAVE":
            audio_format = "wav"
        elif (prefix.startswith((b"fLaC", b"OggS", b"ID3"))
              or content_type in ("audio/flac", "audio/x-flac", "audio/ogg", "audio/mpeg", "audio/mp3")
              or (len(prefix) >= 2 and prefix[0] == 0xFF and prefix[1] & 0xE6 in (0xE2, 0xE4, 0xE6))):
            audio_format = "container"
        else:
            audio_format = "pcm"
        return audio_format, _with_prefix(bytes(prefix), parts)


class DeepSeekTTSProvider(_HTTPProvider):
    provider_type = "deepseek"
    display_name = "DeepSeek TTS"
    default_base = "https://api.deepseek.com/v1"
    default_voices = [("stella", "tts_voice_stella"), ("tide", "tts_voice_tide")]
    speed_on_client = True

    def synthesize_stream(self, text, voice, speed, cancel_event):
        body = {"text": text, "voice_id": voice, "format": self.profile.get("response_format", "pcm"),
                "filter_markdown": True, **self.profile.get("extra_body", {})}
        yield from self._stream("POST", _endpoint(self.profile.get("api_base", self.default_base), "/tools/tts"),
                                body, body["format"], cancel_event)


class OpenAICompatTTSProvider(_HTTPProvider):
    provider_type = "openai_compat"
    display_name = "OpenAI-compatible TTS"
    default_base = "https://api.openai.com/v1"
    default_model = "tts-1"
    default_voices = [(voice, voice) for voice in ("alloy", "echo", "fable", "onyx", "nova", "shimmer")]

    def synthesize_stream(self, text, voice, speed, cancel_event):
        body = {"model": self.profile.get("model", self.default_model), "input": text,
                "voice": voice, "response_format": self.profile.get("response_format", "pcm"),
                "speed": speed, **self.profile.get("extra_body", {})}
        yield from self._stream("POST", _endpoint(self.profile.get("api_base", self.default_base), "/audio/speech"),
                                body, body["response_format"], cancel_event)


class LocalHTTPTTSProvider(_HTTPProvider):
    provider_type = "local_http"
    display_name = "Local HTTP TTS"
    default_base = "http://127.0.0.1:9880/tts"
    default_voices = [("default", "tts_voice_default")]

    def synthesize_stream(self, text, voice, speed, cancel_event):
        body = {"text": text, "voice": voice, "speed": speed}
        if model := self.profile.get("model"):
            body["model"] = model
        fields = self.profile.get("request_fields", {})
        body = {fields.get(key, key): value for key, value in body.items()
                if fields.get(key, key)}
        body.update(self.profile.get("extra_body", {}))
        yield from self._stream(self.profile.get("method", "POST"),
                                self.profile.get("api_base", self.default_base),
                                body, self.profile.get("response_format", "auto"), cancel_event)


FISH_AUDIO_MODELS = (
    ("s3-pro", "tts_fish_model_s3_pro"),
    ("s3-pro-free", "tts_fish_model_s3_pro_free"),
    ("s2.1-pro", "tts_fish_model_s2_1_pro"),
    ("s2.1-pro-free", "tts_fish_model_s2_1_pro_free"),
    ("s2-pro", "tts_fish_model_s2_pro"),
    ("drama-3", "tts_fish_model_drama_3"),
    ("s1", "tts_fish_model_s1"),
)

FISH_EMOTION_MODES = (
    "off",
    "auto",
    "whispering",
    "soft tone",
    "happy",
    "excited",
    "sigh",
)


def _format_fish_tag(tag: str, model: str) -> str:
    cleaned = tag.strip().strip("[]()")
    if not cleaned:
        return ""
    if (model or "").strip().lower() == "s1":
        return f"({cleaned})"
    return f"[{cleaned}]"


def _infer_fish_emotion_tag(text: str, recent_texts: tuple[str, ...] = ()) -> str:
    stripped = text.strip()
    if not stripped:
        return ""
    if any(tok in stripped for tok in ("哈哈", "嘻嘻", "呵呵", "噗")):
        return "laughing"
    if any(tok in stripped for tok in ("叹气", "唉", "哎呀", "好累", "呜")):
        return "sigh"
    if "!" in stripped or "！" in stripped:
        if "…" in stripped or "..." in stripped or "～" in stripped:
            return "soft tone"
        return "excited"
    if "?" in stripped or "？" in stripped:
        return "curious"
    if "…" in stripped or "..." in stripped or "～" in stripped or "~" in stripped:
        # Keep gentle whisper continuity if previous lines were also soft/whispering.
        soft_recent = sum(1 for prev in recent_texts[-2:] if any(m in prev for m in ("…", "...", "～", "~")))
        return "whispering" if soft_recent >= 1 else "soft tone"
    if recent_texts:
        last = recent_texts[-1]
        if any(m in last for m in ("…", "...", "～", "~")) and len(stripped) <= 22:
            return "soft tone"
    return ""


def apply_fish_emotion_context(text: str, emotion_mode: str, model: str = "s3-pro",
                               recent_texts: tuple[str, ...] = ()) -> str:
    stripped = text.strip()
    if not stripped or not emotion_mode or emotion_mode == "off":
        return stripped
    # Respect inline emotion/style tags already produced by the text or LLM translator.
    if stripped.startswith(("[", "(")):
        return stripped
    raw_tag = _infer_fish_emotion_tag(stripped, recent_texts) if emotion_mode == "auto" else emotion_mode
    formatted = _format_fish_tag(raw_tag, model)
    return f"{formatted} {stripped}" if formatted else stripped


def fetch_fish_audio_voices(api_base: str, api_key: str, proxy: str = "none",
                            timeout: float = 15, *, transport=None) -> list[tuple[str, str]]:
    """Fetch all trained TTS voice models belonging to the Fish Audio API key."""
    if not api_key or not api_key.strip():
        raise ValueError("Fish Audio API key is required")
    base = (api_base or FishAudioTTSProvider.default_base).strip()
    url_base = httpx.URL(base)
    root_path = url_base.path.rstrip("/")
    if root_path.endswith("/v1/tts"):
        root_path = root_path[:-7]
    elif root_path.endswith("/v1"):
        root_path = root_path[:-3]
    model_url = url_base.copy_with(path=(root_path + "/model") if root_path else "/model")

    headers = {"Authorization": f"Bearer {api_key.strip()}"}
    voices: list[tuple[str, str]] = []
    seen: set[str] = set()
    with httpx.Client(
        timeout=timeout,
        trust_env=proxy == "system",
        proxy=proxy if proxy not in ("none", "system", "") else None,
        transport=transport,
    ) as client:
        for page in range(1, 11):
            resp = client.get(
                model_url,
                params={"self": "true", "type": "tts", "page_size": 100, "page_number": page},
                headers=headers,
            )
            resp.raise_for_status()
            payload = resp.json()
            items = payload.get("items") if isinstance(payload, dict) else None
            if not isinstance(items, list):
                break
            for item in items:
                if not isinstance(item, dict):
                    continue
                voice_id = str(item.get("_id") or item.get("id") or "").strip()
                if not voice_id or voice_id in seen:
                    continue
                state = str(item.get("state") or "").lower()
                if state and state not in ("trained", "ready", "active"):
                    continue
                title = str(item.get("title") or item.get("name") or voice_id).strip()
                seen.add(voice_id)
                voices.append((voice_id, title))
            if not payload.get("has_more") or len(items) < 100:
                break
    return voices


class FishAudioTTSProvider(_HTTPProvider):
    provider_type = "fish_audio"
    display_name = "Fish Audio"
    default_base = "https://api.fish.audio"
    default_model = "s3-pro"
    default_voices = [("default", "tts_voice_default")]

    def synthesize_stream(self, text, voice, speed, cancel_event, context=()):
        model = (self.profile.get("model") or self.default_model).strip() or self.default_model
        audio_format = self.profile.get("response_format", "pcm")
        sample_rate = int(self.profile.get("pcm_sample_rate", 24000))
        spoken = apply_fish_emotion_context(
            text, self.profile.get("emotion_mode", "off"), model, context or ()
        )
        body = {
            "text": spoken,
            "format": audio_format,
            "sample_rate": sample_rate,
            "latency": self.profile.get("latency", "balanced"),
            "prosody": {"speed": round(float(speed), 2), "volume": 0.0},
        }
        if voice and voice != "default":
            body["reference_id"] = voice
        body.update(self.profile.get("extra_body", {}))
        yield from self._stream(
            "POST",
            _endpoint(self.profile.get("api_base", self.default_base), "/v1/tts"),
            body,
            body.get("format", audio_format),
            cancel_event,
            extra_headers={"model": model},
        )


TTS_PROVIDER_REGISTRY = {provider.provider_type: provider for provider in (
    DeepSeekTTSProvider, FishAudioTTSProvider, OpenAICompatTTSProvider, LocalHTTPTTSProvider,
)}


def tts_profile_defaults(provider_type="deepseek"):
    provider = TTS_PROVIDER_REGISTRY[provider_type]
    voices = [voice for voice, _ in provider.default_voices]
    return {
        "provider": provider_type, "name": provider.display_name,
        "api_base": provider.default_base, "api_key": "", "model": provider.default_model,
        "voices": voices, "voice": voices[0], "voice_labels": {},
        "reuse_translation_key": provider_type == "deepseek",
        "emotion_mode": "auto" if provider_type == "fish_audio" else "off",
        "response_format": "auto" if provider_type == "local_http" else "pcm",
        "proxy": "system" if provider_type == "fish_audio" else "none",
        "timeout": 15, "method": "POST",
        "pcm_sample_rate": 24000, "pcm_channels": 1, "extra_body": {},
    }


def _bounded(value, default, low, high):
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return max(low, min(high, number)) if np.isfinite(number) else default


def load_tts_settings(config, saved=None):
    """Merge YAML defaults and saved user preferences without modifying either."""
    settings = {
        "tts_enabled": False, "tts_mute_tab": True, "tts_sync_subtitle": False,
        "tts_loopback_guard": True, "tts_output_device": None, "tts_volume": 1.0,
        "tts_speed": 1.0, "tts_queue_policy": "drop_oldest", "tts_active_profile": 0,
        "tts_profiles": [tts_profile_defaults()],
    }
    for source in (config.get("tts") or {}, saved or {}):
        settings.update({key: source[key] for key in settings if key in source})

    profiles = []
    raw_profiles = settings["tts_profiles"]
    for raw in raw_profiles if isinstance(raw_profiles, list) else []:
        if not isinstance(raw, dict):
            continue
        provider = raw.get("provider", "deepseek")
        if not isinstance(provider, str) or provider not in TTS_PROVIDER_REGISTRY:
            continue
        profile = tts_profile_defaults(provider)
        for key in ("name", "api_base", "api_key", "model", "proxy"):
            if isinstance(raw.get(key), str):
                profile[key] = raw[key].strip()
        if isinstance(raw.get("voices"), list):
            voices = list(dict.fromkeys(voice.strip() for voice in raw["voices"]
                                        if isinstance(voice, str) and voice.strip()))
            profile["voices"] = voices or profile["voices"]
        voice = raw.get("voice")
        profile["voice"] = voice if voice in profile["voices"] else profile["voices"][0]
        if isinstance(raw.get("voice_labels"), dict):
            profile["voice_labels"] = {
                str(k).strip(): str(v).strip()
                for k, v in raw["voice_labels"].items()
                if isinstance(k, str) and k.strip() and isinstance(v, str) and v.strip()
            }
        if isinstance(raw.get("emotion_mode"), str) and raw["emotion_mode"].strip():
            profile["emotion_mode"] = raw["emotion_mode"].strip()
        profile["reuse_translation_key"] = raw.get("reuse_translation_key", profile["reuse_translation_key"]) is True
        formats = ("pcm", "wav", "auto") if profile["provider"] == "local_http" else ("pcm", "wav")
        for key, options in (("response_format", formats), ("method", ("POST", "GET"))):
            if raw.get(key) in options:
                profile[key] = raw[key]
        for key in ("extra_body", "request_fields"):
            if isinstance(raw.get(key), dict):
                profile[key] = dict(raw[key])
        profile["timeout"] = _bounded(raw.get("timeout"), 15, 1, 120)
        profile["pcm_sample_rate"] = int(_bounded(raw.get("pcm_sample_rate"), 24000, 1000, 384000))
        profile["pcm_channels"] = int(_bounded(raw.get("pcm_channels"), 1, 1, 32))
        profiles.append(profile)

    settings["tts_profiles"] = profiles or [tts_profile_defaults()]
    settings["tts_active_profile"] = int(_bounded(
        settings["tts_active_profile"], 0, 0, len(settings["tts_profiles"]) - 1
    ))
    settings["tts_volume"] = _bounded(settings["tts_volume"], 1, 0, 2)
    settings["tts_speed"] = _bounded(settings["tts_speed"], 1, 0.7, 1.6)
    if settings["tts_queue_policy"] not in tuple(_QUEUE_LIMITS):
        settings["tts_queue_policy"] = "drop_oldest"
    if not isinstance(settings["tts_output_device"], str) or settings["tts_output_device"] == "default":
        settings["tts_output_device"] = None
    for key in ("tts_enabled", "tts_mute_tab", "tts_sync_subtitle", "tts_loopback_guard"):
        settings[key] = settings[key] is True
    return settings


def resolve_tts_profile(profile, translation_models):
    """Use the first matching origin, without copying the key to saved settings."""
    if profile["provider"] != "deepseek" or profile["api_key"] or not profile["reuse_translation_key"]:
        return profile

    def origin(base):
        try:
            url = urlsplit(base)
            if url.scheme in ("https", "http") and url.hostname:
                port = url.port
                if port is None:
                    port = 443 if url.scheme == "https" else 80
                return url.scheme, url.hostname, port
        except ValueError:
            pass
        return None

    target = origin(profile["api_base"])
    for model in translation_models:
        if target and origin(model.get("api_base") or "") == target and model.get("api_key"):
            return {**profile, "api_key": model["api_key"]}
    return profile


class _WASAPISink:
    """Pull small blocks from the playback worker; emit silence on cancellation."""

    def __init__(self):
        import pyaudiowpatch as pyaudio

        self._pyaudio = pyaudio
        self._pa = None
        self._stream = None
        self._format = None
        self._blocks = queue.Queue(maxsize=3)
        self._current = None
        self._audible_until = 0.0
        self._previous_sample = None
        self._phase = 0.0

    def _open(self, source_rate, device):
        pa = self._pa = self._pyaudio.PyAudio()
        index = pa.get_host_api_info_by_type(self._pyaudio.paWASAPI)["defaultOutputDevice"]
        if device and device != "default":
            index = next((info["index"] for info in pa.get_device_info_generator_by_host_api(
                host_api_type=self._pyaudio.paWASAPI
            ) if info["maxOutputChannels"] > 0 and info["name"] == device), -1)
        if index < 0:
            raise OSError("WASAPI output device is unavailable")
        info = pa.get_device_info_by_index(index)
        self._rate = int(info["defaultSampleRate"])
        self._channels = min(2, info["maxOutputChannels"])
        self._block_frames = max(1, self._rate // 100)
        self._stream = pa.open(
            format=self._pyaudio.paFloat32, channels=self._channels, rate=self._rate,
            output=True, output_device_index=index, frames_per_buffer=self._block_frames,
            stream_callback=self._pull,
        )
        self._format = source_rate, device

    def _pull(self, _input, frame_count, timing, _status):
        bytes_per_frame = self._channels * 4
        output = bytearray(frame_count * bytes_per_frame)
        offset = 0
        while offset < len(output):
            if self._current is None:
                try:
                    self._current = self._blocks.get_nowait()
                except queue.Empty:
                    break
            data, cancel, started = self._current
            if cancel.is_set():
                self._current = None
                self._blocks.task_done()
                continue
            count = min(len(data), len(output) - offset)
            output[offset:offset + count] = data[:count]
            offset += count
            delay = max(0.0, timing["output_buffer_dac_time"] - timing["current_time"])
            self._audible_until = time.monotonic() + delay + offset / (bytes_per_frame * self._rate)
            started()
            self._current = (data[count:], cancel, started) if count < len(data) else None
            if self._current is None:
                self._blocks.task_done()
        return bytes(output), self._pyaudio.paContinue

    def write(self, audio, rate, device, cancel, started):
        for attempt in range(2):
            try:
                if self._format != (rate, device):
                    self.close()
                    self._open(rate, device)
                self._write_blocks(audio, rate, cancel, started)
                return
            except OSError:
                self.close()
                if attempt or cancel.is_set():
                    raise

    def _write_blocks(self, audio, rate, cancel, started):
        if not len(audio):
            return
        if rate != self._rate:
            # Keep the fractional phase across HTTP packet boundaries.
            if len(audio) == 1 and self._phase >= 0.0:
                self._previous_sample = audio[0]
                self._phase -= 1.0
                return
            if self._previous_sample is None:
                self._previous_sample = audio[0]
            step = rate / self._rate
            positions = np.arange(self._phase, len(audio) - 1, step)
            self._phase = max(-1.0, self._phase + len(positions) * step - len(audio))
            last_sample = audio[-1]
            audio = np.interp(positions, np.arange(-1, len(audio)),
                              np.concatenate(([self._previous_sample], audio))).astype(np.float32)
            self._previous_sample = last_sample
            # The next block can interpolate from the final input sample.
        for offset in range(0, len(audio), self._block_frames):
            block = audio[offset:offset + self._block_frames]
            data = np.repeat(block, self._channels).tobytes()
            while not cancel.is_set():
                if not self._stream.is_active():
                    raise OSError("WASAPI stream stopped")
                try:
                    self._blocks.put((data, cancel, started), timeout=0.01)
                    break
                except queue.Full:
                    continue

    def drain(self, cancel):
        while self._stream and not cancel.is_set():
            if not self._blocks.unfinished_tasks and time.monotonic() >= self._audible_until:
                return
            if not self._stream.is_active():
                raise OSError("WASAPI stream stopped")
            cancel.wait(0.005)

    def close(self):
        if self._stream is not None:
            self._stream.close()
            self._stream = None
        if self._pa is not None:
            self._pa.terminate()
            self._pa = None
        self._format = None
        self._blocks = queue.Queue(maxsize=3)
        self._current = None
        self._audible_until = 0.0
        self._previous_sample = None
        self._phase = 0.0


@dataclass
class _Utterance:
    msg_id: int
    text: str
    on_started: Callable[[], None] | None = None
    on_finished: Callable[[str, str], None] | None = None
    preview: bool = False


class TTSManager:
    """Keep queue operations independent of HTTP and audio device I/O."""

    def __init__(self, profile=None, *, sink_factory=_WASAPISink):
        self._profile = profile or tts_profile_defaults()
        self._device = None
        self._volume = 1.0
        self._speed = 1.0
        self._policy = "drop_oldest"
        self._enabled = False
        self._closed = False
        self._pending = deque()
        self._condition = threading.Condition()
        self._active_cancel = None
        self._active_preview = False
        self._worker = None
        self._sink_factory = sink_factory
        # A cancelled request stuck before the response headers must not block
        # playback of the next utterance or spawn an unbounded number of threads.
        self._synth_slots = threading.BoundedSemaphore(2)
        self._speech_state = False, float("-inf")
        self._recent_texts = deque(maxlen=4)

    @property
    def is_speaking(self):
        return self._speech_state[0]

    @property
    def last_speech_end_time(self):
        return self._speech_state[1]

    def loopback_gate(self, tail=0.25):
        speaking, ended = self._speech_state
        return speaking or time.monotonic() - ended < tail

    def update_config(self, profile, *, device=None, volume=1.0, speed=1.0,
                      queue_policy="drop_oldest"):
        with self._condition:
            config_changed = (profile, device, speed) != (self._profile, self._device, self._speed)
            self._profile, self._device, self._speed = profile, device, speed
            self._volume, self._policy = volume, queue_policy
            if config_changed:
                dropped = self._clear_locked()
            else:
                limit = _QUEUE_LIMITS[queue_policy]
                dropped = []
                while len(self._pending) > limit:
                    dropped.append(self._pending.popleft())
        self._cancelled(dropped)

    def set_enabled(self, enabled):
        with self._condition:
            if self._enabled == enabled:
                return
            self._enabled = bool(enabled)
            if enabled:
                return
            dropped = self._clear_locked()
        self._cancelled(dropped)

    def enqueue(self, msg_id, text, *, on_started=None, on_finished=None):
        return self._enqueue(_Utterance(msg_id, text, on_started, on_finished))

    def speak_test(self, text="你好，这是 LiveTranslate 的语音试听。", *, on_finished=None):
        return self._enqueue(_Utterance(-1, text, on_finished=on_finished, preview=True))

    def _enqueue(self, job):
        text = (job.text or "").strip()
        if text.lower().startswith("[error:") or not any(char.isalnum() for char in text):
            return False
        job.text = text
        with self._condition:
            if self._closed or not (self._enabled or job.preview):
                return False
            dropped = []
            if self._policy == "interrupt" or job.preview:
                dropped = self._clear_locked(keep_preview=not job.preview)
            limit = _QUEUE_LIMITS[self._policy]
            if len(self._pending) >= limit:
                if self._policy != "drop_oldest" or self._pending[0].preview:
                    return False
                dropped.append(self._pending.popleft())
            self._pending.append(job)
            if self._worker is None:
                self._worker = threading.Thread(target=self._run, daemon=True, name="TTSPlayback")
                self._worker.start()
            self._condition.notify()
        self._cancelled(dropped)
        return True

    def clear(self):
        with self._condition:
            dropped = self._clear_locked()
        self._cancelled(dropped)

    def stop(self):
        with self._condition:
            self._closed = True
            dropped = self._clear_locked()
            self._condition.notify()
            worker = self._worker
        self._cancelled(dropped)
        if worker is not None and worker is not threading.current_thread():
            worker.join(timeout=2)
            if worker.is_alive():
                log.warning("TTS playback worker did not stop within 2 seconds")

    def _clear_locked(self, keep_preview=False):
        if self._active_cancel is not None and not (keep_preview and self._active_preview):
            self._active_cancel.set()
        if not keep_preview:
            self._recent_texts.clear()
        dropped = [job for job in self._pending if not (keep_preview and job.preview)]
        self._pending = deque(job for job in self._pending if keep_preview and job.preview)
        return dropped

    @staticmethod
    def _cancelled(jobs):
        for job in jobs:
            TTSManager._finished(job, "cancelled")

    @staticmethod
    def _finished(job, status, detail=""):
        if job.on_finished:
            try:
                job.on_finished(status, detail)
            except Exception:
                log.exception("TTS completion callback failed")

    def _run(self):
        while True:
            with self._condition:
                self._condition.wait_for(lambda: self._pending or self._closed)
                if self._closed:
                    return
                job = self._pending.popleft()
                cancel = self._active_cancel = _PlaybackCancel()
                self._active_preview = job.preview
                profile, device, speed = self._profile, self._device, self._speed
                context = () if job.preview else tuple(self._recent_texts)
            status, detail = "done", ""
            try:
                self._play(job, profile, device, speed, cancel, context)
            except Exception as exc:
                if not cancel.is_set():
                    status, detail = "error", self._error_detail(exc)
                    log.warning("TTS %s failed: %s", profile["provider"], detail)
            finally:
                if self.is_speaking:
                    self._speech_state = False, time.monotonic()
                with self._condition:
                    if cancel.is_set():
                        status = "cancelled"
                    elif status == "done" and not job.preview:
                        self._recent_texts.append(job.text)
                    self._active_cancel = None
                    self._active_preview = False
            if status == "error":
                cancel.set()
            self._finished(job, status, detail)

    @staticmethod
    def _error_detail(exc):
        if isinstance(exc, httpx.HTTPStatusError):
            return f"HTTP {exc.response.status_code}"
        if isinstance(exc, (httpx.HTTPError, httpx.InvalidURL)):
            return type(exc).__name__
        return str(exc) if isinstance(exc, (OSError, ValueError)) else type(exc).__name__

    def _play(self, job, profile, device, speed, cancel, context=()):
        while not cancel.is_set():
            if self._synth_slots.acquire(timeout=0.01):
                break
        else:
            return
        provider_class = TTS_PROVIDER_REGISTRY[profile["provider"]]
        pieces = queue.Queue(maxsize=6)
        thread = threading.Thread(
            target=self._synthesize, args=(provider_class, profile, job, speed, cancel, pieces, context),
            daemon=True, name="TTSSynthesis",
        )
        try:
            thread.start()
        except RuntimeError:
            self._synth_slots.release()
            raise
        sink = None
        started = False

        def audio_started():
            nonlocal started
            if started or cancel.is_set():
                return
            started = True
            self._speech_state = True, self.last_speech_end_time
            if job.on_started:
                try:
                    job.on_started()
                except Exception:
                    log.exception("TTS start callback failed")

        try:
            while not cancel.is_set():
                try:
                    chunk = pieces.get(timeout=0.01)
                except queue.Empty:
                    continue
                if chunk is None:
                    break
                if isinstance(chunk, Exception):
                    raise chunk
                if not chunk.pcm.size:
                    continue
                if sink is None:
                    sink = self._sink_factory()
                audio = chunk.pcm.astype(np.float32).reshape(-1, chunk.channels)
                if chunk.pcm.dtype.kind == "i" and chunk.pcm.dtype.itemsize == 2:
                    audio /= 32768
                mono = np.clip(audio.mean(axis=1) * self._volume, -1, 1)
                rate = round(chunk.sample_rate * speed) if provider_class.speed_on_client else chunk.sample_rate
                sink.write(mono, rate, device, cancel, audio_started)
            if sink is not None:
                sink.drain(cancel)
            if not started and not cancel.is_set():
                raise ValueError("TTS endpoint returned no playable audio")
        finally:
            if sink is not None:
                sink.close()

    def _synthesize(self, provider_class, profile, job, speed, cancel, pieces, context=()):
        def publish(item):
            while not cancel.is_set():
                try:
                    pieces.put(item, timeout=0.01)
                    return
                except queue.Full:
                    continue

        try:
            if cancel.is_set():
                return
            provider = provider_class(profile)
            try:
                if isinstance(provider, FishAudioTTSProvider):
                    stream = provider.synthesize_stream(job.text, profile["voice"], speed, cancel, context=context)
                else:
                    stream = provider.synthesize_stream(job.text, profile["voice"], speed, cancel)
                for chunk in stream:
                    if cancel.is_set():
                        return
                    publish(chunk)
            finally:
                provider.close()
        except Exception as exc:
            publish(exc)
        else:
            publish(None)
        finally:
            self._synth_slots.release()
