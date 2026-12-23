import json
import logging
import re
import sys
import threading
from pathlib import Path
from urllib.parse import urlsplit

from PyQt6.QtCore import QSize, Qt, QTimer, pyqtSignal
from PyQt6.QtGui import QFont
from PyQt6.QtWidgets import (
    QApplication,
    QCheckBox,
    QComboBox,
    QDialog,
    QDialogButtonBox,
    QDoubleSpinBox,
    QFormLayout,
    QFrame,
    QMessageBox,
    QScrollArea,
    QSpinBox,
    QGroupBox,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QPushButton,
    QTextEdit,
    QVBoxLayout,
    QWidget,
)

from model_manager import download_asr, download_silero, download_whisper_vad
from i18n import t, get_lang
from tts_engine import (
    FISH_AUDIO_MODELS,
    FISH_EMOTION_MODES,
    TTS_PROVIDER_REGISTRY,
    fetch_fish_audio_voices,
    tts_profile_defaults,
)

log = logging.getLogger("LiveTranslate.Dialogs")


def available_screen_height(widget: QWidget) -> int:
    """Usable vertical space on the widget's screen, minus a margin for
    the title bar and taskbar. Keeps windows fully on-screen at high DPI
    scaling (issue #39: 150% on FHD leaves only ~688 logical px)."""
    screen = widget.screen() or QApplication.primaryScreen()
    if screen is None:
        return 600
    return screen.availableGeometry().height() - 60


class _ContentSizedScrollArea(QScrollArea):
    """QScrollArea whose sizeHint tracks the content, bypassing the
    built-in 36x24 font-height cap, so windows open at their natural
    size on large screens and only scroll when the screen is small."""

    def sizeHint(self) -> QSize:
        content = self.widget()
        if content is None:
            return super().sizeHint()
        frame = 2 * self.frameWidth()
        hint = content.sizeHint() + QSize(frame, frame)
        hint.setWidth(hint.width() + self.verticalScrollBar().sizeHint().width())
        return hint


def make_scroll_area(content: QWidget) -> QScrollArea:
    """Wrap content in a borderless vertical scroll area whose sizeHint
    tracks the content, so windows keep their natural size on large
    screens but become scrollable instead of overflowing on small ones."""
    area = _ContentSizedScrollArea()
    area.setWidget(content)
    area.setWidgetResizable(True)
    area.setFrameShape(QFrame.Shape.NoFrame)
    area.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
    return area


class TTSEditDialog(QDialog):
    _voices_fetched = pyqtSignal(object, str)

    def __init__(self, parent=None, profile=None):
        super().__init__(parent)
        self.setWindowTitle(t("tts_edit_profile" if profile else "tts_add_profile"))
        self.setMinimumWidth(460)
        self._voice_labels = {}
        root = QVBoxLayout(self)
        content = QWidget()
        self._form = form = QFormLayout(content)
        form.setContentsMargins(0, 0, 0, 0)
        self._provider = QComboBox()
        for provider in TTS_PROVIDER_REGISTRY:
            self._provider.addItem(t(f"tts_provider_{provider}"), provider)
        self._name, self._api_base, self._api_key, self._model = (QLineEdit() for _ in range(4))
        self._api_key.setEchoMode(QLineEdit.EchoMode.Password)
        self._reuse_key = QCheckBox(t("tts_reuse_key"))
        self._fish_model = QComboBox()
        self._fish_model.setEditable(True)
        for model_id, label_key in FISH_AUDIO_MODELS:
            self._fish_model.addItem(t(label_key), model_id)
        self._fish_model.setToolTip(t("tts_fish_model_hint"))
        self._fetch_row = QWidget()
        fetch_layout = QHBoxLayout(self._fetch_row)
        fetch_layout.setContentsMargins(0, 0, 0, 0)
        self._fetch_voices_btn = QPushButton(t("tts_fetch_voices"))
        self._fetch_voices_btn.clicked.connect(self._start_fetch_voices)
        self._fetch_status = QLabel()
        self._fetch_status.setWordWrap(True)
        fetch_layout.addWidget(self._fetch_voices_btn)
        fetch_layout.addWidget(self._fetch_status, 1)
        self._voices = QTextEdit()
        self._voices.setPlaceholderText(t("tts_voices_hint"))
        self._voices.setMaximumHeight(75)
        self._voice, self._format, self._method, self._proxy = (QComboBox() for _ in range(4))
        self._emotion_mode = QComboBox()
        self._emotion_mode.setEditable(True)
        for mode_key in FISH_EMOTION_MODES:
            i18n_key = "tts_emotion_" + mode_key.replace(" ", "_")
            self._emotion_mode.addItem(t(i18n_key), mode_key)
        self._method.addItems(["POST", "GET"])
        for mode in ("none", "system", "custom"):
            self._proxy.addItem(t(f"proxy_{mode}"), mode)
        self._proxy_url = QLineEdit()
        self._proxy_url.setPlaceholderText("http://127.0.0.1:7890")
        self._timeout = QDoubleSpinBox()
        self._timeout.setRange(1, 120)
        self._timeout.setSuffix(" s")
        self._pcm_rate, self._pcm_channels = QSpinBox(), QSpinBox()
        self._pcm_rate.setRange(1000, 384000)
        self._pcm_channels.setRange(1, 32)
        self._extra_body, self._request_fields = QTextEdit(), QTextEdit()
        for editor in (self._extra_body, self._request_fields):
            editor.setMaximumHeight(70)
        self._request_fields.setPlaceholderText('{"text": "input", "speed": null}')
        self._request_fields.setToolTip(t("tts_request_fields_hint"))
        for label, field in (
            ("tts_provider", self._provider), ("label_display_name", self._name),
            ("label_api_base", self._api_base), ("label_api_key", self._api_key),
            ("", self._reuse_key), ("label_model", self._model),
            ("tts_fish_model", self._fish_model),
            ("", self._fetch_row), ("tts_voices", self._voices),
            ("tts_default_voice", self._voice), ("tts_emotion_mode", self._emotion_mode),
            ("tts_format", self._format),
            ("tts_http_method", self._method), ("label_proxy", self._proxy),
            ("label_proxy_url", self._proxy_url), ("label_timeout", self._timeout),
            ("tts_pcm_rate", self._pcm_rate), ("tts_pcm_channels", self._pcm_channels),
            ("label_extra_body", self._extra_body), ("tts_request_fields", self._request_fields),
        ):
            form.addRow(t(label), field) if label else form.addRow(field)
        root.addWidget(make_scroll_area(content))

        buttons = QDialogButtonBox(QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel)
        buttons.accepted.connect(self._validate)
        buttons.rejected.connect(self.reject)
        root.addWidget(buttons)
        self._voices_fetched.connect(self._on_voices_fetched, Qt.ConnectionType.QueuedConnection)
        self._voices.textChanged.connect(self._refresh_voices)
        self._proxy.currentIndexChanged.connect(self._refresh_proxy)
        profile = profile or tts_profile_defaults()
        self._provider.setCurrentIndex(self._provider.findData(profile["provider"]))
        self._populate(profile)
        self._provider.currentIndexChanged.connect(
            lambda: self._populate(tts_profile_defaults(self._provider.currentData()))
        )
        self.resize(500, min(680, available_screen_height(self)))

    def _populate(self, profile):
        provider = profile["provider"]
        local = provider == "local_http"
        fish = provider == "fish_audio"
        self._voice_labels = dict(profile.get("voice_labels") or {})
        self._fetch_status.setText("")
        self._form.setRowVisible(self._model, provider not in ("deepseek", "fish_audio"))
        self._form.setRowVisible(self._fish_model, fish)
        self._form.setRowVisible(self._reuse_key, provider == "deepseek")
        self._form.setRowVisible(self._fetch_row, fish)
        self._form.setRowVisible(self._emotion_mode, fish)
        self._model.setToolTip("")
        for field in (self._method, self._pcm_rate, self._pcm_channels, self._request_fields):
            self._form.setRowVisible(field, local)
        for field, key in ((self._name, "name"), (self._api_base, "api_base"),
                           (self._api_key, "api_key"), (self._model, "model")):
            field.setText(profile[key])
        fish_model_val = profile.get("model") or "s3-pro"
        m_idx = self._fish_model.findData(fish_model_val)
        if m_idx >= 0:
            self._fish_model.setCurrentIndex(m_idx)
        else:
            self._fish_model.setCurrentText(fish_model_val)
        if profile["name"] == TTS_PROVIDER_REGISTRY[provider].display_name:
            self._name.setText(t(f"tts_provider_{provider}"))
        self._reuse_key.setChecked(profile["reuse_translation_key"])
        self._format.clear()
        for audio_format in (("auto", "pcm", "wav") if local else ("pcm", "wav")):
            self._format.addItem(t("tts_format_auto") if audio_format == "auto" else audio_format.upper(), audio_format)
        self._format.setCurrentIndex(self._format.findData(profile["response_format"]))
        self._voices.setPlainText("\n".join(profile["voices"]))
        self._refresh_voices()
        self._voice.setCurrentIndex(self._voice.findData(profile["voice"]))
        emotion_val = profile.get("emotion_mode", "auto" if fish else "off")
        e_idx = self._emotion_mode.findData(emotion_val)
        if e_idx >= 0:
            self._emotion_mode.setCurrentIndex(e_idx)
        else:
            self._emotion_mode.setCurrentText(emotion_val)
        self._method.setCurrentText(profile["method"])
        proxy = profile["proxy"]
        is_custom = proxy not in ("none", "system", "")
        self._proxy.setCurrentIndex(self._proxy.findData("custom" if is_custom else proxy or "none"))
        self._proxy_url.setText(proxy if is_custom else "")
        self._refresh_proxy()
        self._timeout.setValue(profile["timeout"])
        self._pcm_rate.setValue(profile["pcm_sample_rate"])
        self._pcm_channels.setValue(profile["pcm_channels"])
        for editor, key in ((self._extra_body, "extra_body"), (self._request_fields, "request_fields")):
            editor.setPlainText(json.dumps(profile[key], ensure_ascii=False, indent=2) if profile.get(key) else "")

    def _start_fetch_voices(self):
        api_key = self._api_key.text().strip()
        api_base = self._api_base.text().strip()
        proxy_mode = self._proxy.currentData()
        proxy = self._proxy_url.text().strip() if proxy_mode == "custom" else proxy_mode
        timeout = self._timeout.value()
        self._fetch_voices_btn.setEnabled(False)
        self._fetch_status.setText(t("tts_fetch_voices_pending"))

        def _worker():
            try:
                voices = fetch_fish_audio_voices(api_base, api_key, proxy=proxy, timeout=timeout)
                self._voices_fetched.emit(voices, "")
            except Exception as exc:
                self._voices_fetched.emit(None, str(exc))

        threading.Thread(target=_worker, daemon=True, name="FishVoicesFetch").start()

    def _on_voices_fetched(self, voices, error):
        self._fetch_voices_btn.setEnabled(True)
        if error:
            self._fetch_status.setText(t("tts_fetch_voices_error").format(detail=error))
            return
        if not voices:
            self._fetch_status.setText(t("tts_fetch_voices_empty"))
            return
        self._voice_labels = {vid: title for vid, title in voices}
        self._voices.setPlainText("\n".join(vid for vid, _ in voices))
        self._refresh_voices()
        self._fetch_status.setText(t("tts_fetch_voices_done").format(count=len(voices)))

    def _voice_ids(self):
        values = re.split(r"[,，\n]", self._voices.toPlainText())
        return list(dict.fromkeys(value.strip() for value in values if value.strip()))

    def _refresh_voices(self):
        previous = self._voice.currentData()
        self._voice.clear()
        labels = dict(TTS_PROVIDER_REGISTRY[self._provider.currentData()].default_voices)
        for voice in self._voice_ids():
            label = self._voice_labels.get(voice) or t(labels.get(voice, voice))
            self._voice.addItem(label, voice)
        index = self._voice.findData(previous)
        if index >= 0:
            self._voice.setCurrentIndex(index)

    def _refresh_proxy(self):
        self._proxy_url.setEnabled(self._proxy.currentData() == "custom")

    def _selected_fish_model(self):
        idx = self._fish_model.currentIndex()
        if idx >= 0 and self._fish_model.currentText() == self._fish_model.itemText(idx):
            data = self._fish_model.itemData(idx)
            if isinstance(data, str) and data.strip():
                return data.strip()
        return self._fish_model.currentText().strip() or "s3-pro"

    def _selected_emotion_mode(self):
        idx = self._emotion_mode.currentIndex()
        if idx >= 0 and self._emotion_mode.currentText() == self._emotion_mode.itemText(idx):
            data = self._emotion_mode.itemData(idx)
            if isinstance(data, str):
                return data
        return self._emotion_mode.currentText().strip() or "off"

    def _validate(self):
        try:
            data = self.get_data()
        except (ValueError, TypeError):
            QMessageBox.warning(self, t("error_title"), t("tts_invalid_json"))
            return
        if not data["name"] or not data["voices"] or (data["provider"] == "openai_compat" and not data["model"]):
            QMessageBox.warning(self, t("error_title"), t("tts_required_fields"))
            return
        try:
            api_url = urlsplit(data["api_base"])
            valid = api_url.scheme in ("http", "https") and bool(api_url.hostname)
            _ = api_url.port
            if self._proxy.currentData() == "custom":
                proxy_url = urlsplit(data["proxy"])
                valid = valid and proxy_url.scheme in ("http", "https", "socks5", "socks5h") and bool(proxy_url.hostname)
                _ = proxy_url.port
        except ValueError:
            valid = False
        if not valid:
            QMessageBox.warning(self, t("error_title"), t("tts_invalid_url"))
            return
        self.accept()

    def get_data(self):
        extra = json.loads(self._extra_body.toPlainText().strip() or "{}")
        fields = json.loads(self._request_fields.toPlainText().strip() or "{}")
        if not isinstance(extra, dict) or not isinstance(fields, dict) or any(
            key not in ("text", "model", "voice", "speed") or not (value is None or isinstance(value, str))
            for key, value in fields.items()
        ):
            raise ValueError("Invalid TTS JSON")
        proxy = self._proxy.currentData()
        voice_ids = self._voice_ids()
        labels = {k: v for k, v in self._voice_labels.items() if k in voice_ids}
        provider = self._provider.currentData()
        model_val = self._selected_fish_model() if provider == "fish_audio" else self._model.text().strip()
        return {
            "provider": provider, "name": self._name.text().strip(),
            "api_base": self._api_base.text().strip(), "api_key": self._api_key.text().strip(),
            "reuse_translation_key": self._reuse_key.isChecked(), "model": model_val,
            "voices": voice_ids, "voice": self._voice.currentData(), "voice_labels": labels,
            "emotion_mode": self._selected_emotion_mode(),
            "response_format": self._format.currentData(), "method": self._method.currentText(),
            "proxy": self._proxy_url.text().strip() if proxy == "custom" else proxy,
            "timeout": self._timeout.value(), "extra_body": extra, "request_fields": fields,
            "pcm_sample_rate": self._pcm_rate.value(), "pcm_channels": self._pcm_channels.value(),
        }

SETTINGS_FILE = None  # set by control_panel on import
_save_settings = None  # set by control_panel on import


class _LogCapture(logging.Handler):
    """Captures log output and emits via callback."""

    def __init__(self, callback):
        super().__init__()
        self._callback = callback
        self.setFormatter(logging.Formatter("%(message)s"))

    def emit(self, record):
        try:
            self._callback(self.format(record))
        except Exception:
            pass


_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


class _StderrCapture:
    """Captures stderr (tqdm) and forwards cleaned lines via callback."""

    def __init__(self, callback, original):
        self._cb = callback
        self._orig = original

    def write(self, text):
        if self._orig:
            self._orig.write(text)
        if not text:
            return
        cleaned = _ANSI_RE.sub("", text)
        for line in cleaned.splitlines():
            line = line.strip()
            if line:
                self._cb(line)

    def flush(self):
        if self._orig:
            self._orig.flush()

    def isatty(self):
        return False


class _ModelLoadDialog(QDialog):
    """Modal dialog shown during model download/loading with live log."""

    _log_signal = pyqtSignal(str)

    def __init__(self, message, parent=None):
        super().__init__(parent)
        self.setWindowTitle("LiveTranslate")
        self.setMinimumWidth(500)
        self.setMinimumHeight(300)
        self.setModal(True)
        self.setWindowFlags(
            Qt.WindowType.Dialog
            | Qt.WindowType.WindowTitleHint
            | Qt.WindowType.CustomizeWindowHint
            | Qt.WindowType.MSWindowsFixedSizeDialogHint
        )

        layout = QVBoxLayout(self)
        self._label = QLabel(message)
        self._label.setWordWrap(True)
        layout.addWidget(self._label)

        self._log_view = QTextEdit()
        self._log_view.setReadOnly(True)
        self._log_view.setFont(QFont("Consolas", 8))
        self._log_view.setStyleSheet(
            "background: #1e1e2e; color: #cdd6f4; border: 1px solid #444;"
        )
        layout.addWidget(self._log_view)

        self._log_signal.connect(self._append_log)
        self._log_handler = _LogCapture(self._log_signal.emit)
        self._log_handler.setLevel(logging.INFO)
        logging.getLogger().addHandler(self._log_handler)

    def _append_log(self, text):
        self._log_view.append(text)
        self._log_view.verticalScrollBar().setValue(
            self._log_view.verticalScrollBar().maximum()
        )

    def done(self, result):
        logging.getLogger().removeHandler(self._log_handler)
        super().done(result)


class SetupWizardDialog(QDialog):
    """First-launch wizard: choose hub, download models."""

    _log_signal = pyqtSignal(str)

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setWindowTitle(t("window_setup"))
        self.setMinimumWidth(520)
        self.setMinimumHeight(400)
        self.setWindowFlags(
            Qt.WindowType.Dialog
            | Qt.WindowType.WindowTitleHint
            | Qt.WindowType.CustomizeWindowHint
            | Qt.WindowType.MSWindowsFixedSizeDialogHint
        )

        layout = QVBoxLayout(self)

        hub_group = QGroupBox(t("group_download_source"))
        hub_layout = QVBoxLayout(hub_group)
        self._hub_combo = QComboBox()
        self._hub_combo.addItems(
            [
                t("hub_modelscope_full"),
                t("hub_huggingface_full"),
            ]
        )
        # Default source by system language: Chinese -> ModelScope, others -> HuggingFace
        _sys_lang = get_lang()
        self._hub_combo.setCurrentIndex(0 if _sys_lang == "zh" else 1)
        log.info(
            f"Default hub by lang: {_sys_lang} -> "
            f"{'ms (ModelScope)' if _sys_lang == 'zh' else 'hf (HuggingFace)'}"
        )
        hub_layout.addWidget(self._hub_combo)
        layout.addWidget(hub_group)

        proxy_group = QGroupBox(t("group_download_proxy"))
        proxy_form = QFormLayout(proxy_group)
        self._proxy_mode = QComboBox()
        self._proxy_mode.addItems(
            [t("proxy_none"), t("proxy_system"), t("proxy_custom")]
        )
        # Default to following the system proxy for model downloads
        self._proxy_mode.setCurrentIndex(1)
        self._proxy_mode.currentIndexChanged.connect(self._on_proxy_mode_changed)
        self._proxy_url = QLineEdit()
        self._proxy_url.setPlaceholderText("http://127.0.0.1:7890")
        self._proxy_url.setEnabled(False)
        self._proxy_url.textEdited.connect(self._reset_countdown)
        proxy_form.addRow(t("label_proxy"), self._proxy_mode)
        proxy_form.addRow(t("label_proxy_url"), self._proxy_url)
        layout.addWidget(proxy_group)

        self._download_btn = QPushButton(t("btn_start_download"))
        self._download_btn.clicked.connect(self._start_download)
        layout.addWidget(self._download_btn)

        self._log_view = QTextEdit()
        self._log_view.setReadOnly(True)
        self._log_view.setFont(QFont("Consolas", 8))
        self._log_view.setStyleSheet(
            "background: #1e1e2e; color: #cdd6f4; border: 1px solid #444;"
        )
        self._log_view.hide()
        layout.addWidget(self._log_view)

        self._error = None
        self._log_signal.connect(self._append_log)
        self._log_handler = _LogCapture(self._log_signal.emit)

        # Auto-start countdown
        self._countdown = 15
        self._auto_timer = QTimer()
        self._auto_timer.setInterval(1000)
        self._auto_timer.timeout.connect(self._tick_countdown)
        self._auto_timer.start()
        self._update_btn_countdown()

        self._hub_combo.currentIndexChanged.connect(self._reset_countdown)

    def _update_btn_countdown(self):
        self._download_btn.setText(
            f"{t('btn_start_download')} ({self._countdown}s)"
        )

    def _reset_countdown(self):
        self._countdown = 15
        self._auto_timer.start()
        self._update_btn_countdown()

    def _on_proxy_mode_changed(self, index):
        self._proxy_url.setEnabled(index == 2)
        self._reset_countdown()

    def _download_proxy(self) -> str:
        index = self._proxy_mode.currentIndex()
        if index == 1:
            return "system"
        if index == 2:
            return self._proxy_url.text().strip() or "system"
        return "none"

    def _tick_countdown(self):
        self._countdown -= 1
        if self._countdown <= 0:
            self._auto_timer.stop()
            self._start_download()
        else:
            self._update_btn_countdown()

    def _append_log(self, text):
        self._log_view.append(text)
        self._log_view.verticalScrollBar().setValue(
            self._log_view.verticalScrollBar().maximum()
        )

    def _start_download(self):
        self._auto_timer.stop()
        self._download_btn.setText(t("btn_start_download"))
        self._download_btn.setEnabled(False)
        self._hub_combo.setEnabled(False)
        self._proxy_mode.setEnabled(False)
        self._proxy_url.setEnabled(False)
        self._log_view.show()

        hub = "ms" if self._hub_combo.currentIndex() == 0 else "hf"
        self._proxy = self._download_proxy()

        logging.getLogger().addHandler(self._log_handler)
        self._orig_stderr = sys.stderr
        sys.stderr = _StderrCapture(self._log_signal.emit, self._orig_stderr)

        self._error = None
        self._download_thread = threading.Thread(
            target=self._download_worker, args=(hub, self._proxy), daemon=True
        )
        self._download_thread.start()

        self._poll_timer = QTimer()
        self._poll_timer.setInterval(200)
        self._poll_timer.timeout.connect(self._check_done)
        self._poll_timer.start()

    def _download_worker(self, hub, proxy):
        try:
            download_silero(proxy=proxy)
            download_asr("funasr", model_size="sensevoice-small", hub=hub, proxy=proxy)
        except Exception as e:
            self._error = str(e)
            log.error(f"Download failed: {e}", exc_info=True)

    def _check_done(self):
        if self._download_thread.is_alive():
            return
        self._poll_timer.stop()
        sys.stderr = self._orig_stderr
        logging.getLogger().removeHandler(self._log_handler)

        if self._error:
            self._append_log(f"\n{t('download_failed').format(error=self._error)}")
            self._download_btn.setEnabled(True)
            self._download_btn.setText(t("btn_retry"))
            self._hub_combo.setEnabled(True)
            self._proxy_mode.setEnabled(True)
            self._proxy_url.setEnabled(self._proxy_mode.currentIndex() == 2)
            return

        self._append_log(f"\n{t('download_complete')}")
        hub = "ms" if self._hub_combo.currentIndex() == 0 else "hf"
        from control_panel import _save_settings

        settings = {
            "hub": hub,
            "download_proxy": self._proxy,
            "asr_engine": "funasr",
            "funasr_model": "sensevoice-small",
            "vad_mode": "silero",
            "vad_threshold": 0.3,
            "energy_threshold": 0.02,
            "min_speech_duration": 1.0,
            "max_speech_duration": 8.0,
            "silence_mode": "auto",
            "silence_duration": 0.8,
            "asr_language": "auto",
            "target_language": "zh",
        }
        _save_settings(settings)
        QTimer.singleShot(500, self.accept)


class ModelDownloadDialog(QDialog):
    """Download missing models (non-first-launch) with live log."""

    _log_signal = pyqtSignal(str)

    def __init__(self, missing_models, hub="ms", proxy="system", parent=None):
        super().__init__(parent)
        self.setWindowTitle(t("window_download"))
        self.setMinimumWidth(520)
        self.setMinimumHeight(300)
        self.setWindowFlags(
            Qt.WindowType.Dialog
            | Qt.WindowType.WindowTitleHint
            | Qt.WindowType.CustomizeWindowHint
            | Qt.WindowType.MSWindowsFixedSizeDialogHint
        )

        layout = QVBoxLayout(self)

        names = ", ".join(m["name"] for m in missing_models)
        info = QLabel(t("downloading_models").format(names=names))
        info.setWordWrap(True)
        layout.addWidget(info)

        self._log_view = QTextEdit()
        self._log_view.setReadOnly(True)
        self._log_view.setFont(QFont("Consolas", 8))
        self._log_view.setStyleSheet(
            "background: #1e1e2e; color: #cdd6f4; border: 1px solid #444;"
        )
        layout.addWidget(self._log_view)

        self._close_btn = QPushButton(t("btn_close"))
        self._close_btn.clicked.connect(self.reject)
        self._close_btn.hide()
        layout.addWidget(self._close_btn)

        self._missing = missing_models
        self._hub = hub
        self._proxy = proxy
        self._error = None

        self._log_signal.connect(self._append_log)
        self._log_handler = _LogCapture(self._log_signal.emit)

        QTimer.singleShot(100, self._start_download)

    def _append_log(self, text):
        self._log_view.append(text)
        self._log_view.verticalScrollBar().setValue(
            self._log_view.verticalScrollBar().maximum()
        )

    def _start_download(self):
        logging.getLogger().addHandler(self._log_handler)
        self._orig_stderr = sys.stderr
        sys.stderr = _StderrCapture(self._log_signal.emit, self._orig_stderr)

        self._download_thread = threading.Thread(
            target=self._download_worker, daemon=True
        )
        self._download_thread.start()

        self._poll_timer = QTimer()
        self._poll_timer.setInterval(200)
        self._poll_timer.timeout.connect(self._check_done)
        self._poll_timer.start()

    def _download_worker(self):
        try:
            for m in self._missing:
                if m["type"] == "silero-vad":
                    download_silero(proxy=self._proxy)
                elif m["type"] == "whisper-vad":
                    # Must precede the generic "whisper-" branch below, which
                    # would otherwise read this type as Whisper size "vad".
                    download_whisper_vad(proxy=self._proxy)
                elif m["type"] in (
                    "sensevoice",
                    "funasr-nano",
                    "funasr-mlt-nano",
                    "anime-whisper",
                    "kotoba-whisper",
                ):
                    download_asr(m["type"], hub=self._hub, proxy=self._proxy)
                elif m["type"].startswith("funasr:"):
                    model_key = m["type"].split(":", 1)[1]
                    download_asr(
                        "funasr",
                        model_size=model_key,
                        hub=self._hub,
                        proxy=self._proxy,
                    )
                elif m["type"].startswith("whisper-"):
                    size = m["type"].replace("whisper-", "")
                    download_asr(
                        "whisper", model_size=size, hub=self._hub, proxy=self._proxy
                    )
        except Exception as e:
            self._error = str(e)
            log.error(f"Download failed: {e}", exc_info=True)

    def _check_done(self):
        if self._download_thread.is_alive():
            return
        self._poll_timer.stop()
        sys.stderr = self._orig_stderr
        logging.getLogger().removeHandler(self._log_handler)

        if self._error:
            self._append_log(f"\n{t('download_failed').format(error=self._error)}")
            self._close_btn.show()
            return

        self._append_log(f"\n{t('download_complete')}")
        QTimer.singleShot(500, self.accept)


class ModelEditDialog(QDialog):
    """Dialog for adding/editing a model configuration."""

    def __init__(self, parent=None, model_data=None):
        super().__init__(parent)
        self.setWindowTitle(
            t("dialog_edit_model") if model_data else t("dialog_add_model")
        )
        self.setMinimumWidth(500)

        root = QVBoxLayout(self)
        content = QWidget()
        content_layout = QVBoxLayout(content)
        content_layout.setContentsMargins(0, 0, 0, 0)

        # --- Basic section ---
        basic_group = QGroupBox()
        basic_group.setFlat(True)
        layout = QFormLayout(basic_group)

        self._name = QLineEdit()
        self._api_base = QLineEdit()
        self._api_key = QLineEdit()
        self._api_key.setEchoMode(QLineEdit.EchoMode.Password)
        self._model = QLineEdit()

        self._proxy_mode = QComboBox()
        self._proxy_mode.addItems(
            [t("proxy_none"), t("proxy_system"), t("proxy_custom")]
        )
        self._proxy_mode.currentIndexChanged.connect(self._on_proxy_mode_changed)
        self._proxy_url = QLineEdit()
        self._proxy_url.setPlaceholderText("http://127.0.0.1:7890")
        self._proxy_url.setEnabled(False)

        self._no_system_role = QCheckBox(t("no_system_role"))
        self._no_system_role.setToolTip(t("no_system_role_hint"))
        self._thinking_style = QComboBox()
        for style_key in ("auto", "deepseek", "qwen", "vllm", "openai", "off"):
            self._thinking_style.addItem(t(f"thinking_style_{style_key}"), style_key)
        self._thinking_style.setToolTip(t("thinking_style_hint"))
        self._streaming = QCheckBox(t("streaming"))
        self._streaming.setToolTip(t("streaming_hint"))
        self._streaming.setChecked(True)
        self._json_response = QCheckBox(t("json_response"))
        self._json_response.setToolTip(t("json_response_hint"))
        self._context_turns = QSpinBox()
        self._context_turns.setRange(0, 20)
        self._context_turns.setValue(0)
        self._context_turns.setToolTip(t("context_turns_hint"))

        price_suffix = t("price_suffix")
        self._input_price = QDoubleSpinBox()
        self._input_price.setRange(0, 999)
        self._input_price.setDecimals(2)
        self._input_price.setSuffix(price_suffix)
        self._input_price.setSpecialValueText("—")
        self._output_price = QDoubleSpinBox()
        self._output_price.setRange(0, 999)
        self._output_price.setDecimals(2)
        self._output_price.setSuffix(price_suffix)
        self._output_price.setSpecialValueText("—")

        price_row = QHBoxLayout()
        price_row.addWidget(QLabel(t("label_input_price")))
        price_row.addWidget(self._input_price)
        price_row.addWidget(QLabel(t("label_output_price")))
        price_row.addWidget(self._output_price)

        layout.addRow(t("label_display_name"), self._name)
        layout.addRow(t("label_api_base"), self._api_base)
        layout.addRow(t("label_api_key"), self._api_key)
        layout.addRow(t("label_model"), self._model)
        layout.addRow(t("label_proxy"), self._proxy_mode)
        layout.addRow(t("label_proxy_url"), self._proxy_url)
        layout.addRow(t("label_pricing"), price_row)
        layout.addRow(t("label_context_turns"), self._context_turns)
        layout.addRow(t("label_thinking"), self._thinking_style)
        layout.addRow("", self._streaming)
        layout.addRow("", self._json_response)
        layout.addRow("", self._no_system_role)

        content_layout.addWidget(basic_group)

        # --- Advanced section ---
        adv_group = QGroupBox(t("label_advanced_params"))
        adv_layout = QFormLayout(adv_group)
        adv_group.setToolTip(t("override_hint"))

        self._adv_temperature = QDoubleSpinBox()
        self._adv_temperature.setRange(0.0, 2.0)
        self._adv_temperature.setDecimals(2)
        self._adv_temperature.setSingleStep(0.1)
        self._adv_temperature.setValue(0.3)

        self._adv_top_p = QDoubleSpinBox()
        self._adv_top_p.setRange(0.0, 1.0)
        self._adv_top_p.setDecimals(2)
        self._adv_top_p.setSingleStep(0.05)
        self._adv_top_p.setValue(1.0)

        self._adv_max_tokens = QSpinBox()
        self._adv_max_tokens.setRange(1, 32768)
        self._adv_max_tokens.setValue(1024)

        self._adv_freq_penalty = QDoubleSpinBox()
        self._adv_freq_penalty.setRange(-2.0, 2.0)
        self._adv_freq_penalty.setDecimals(2)
        self._adv_freq_penalty.setSingleStep(0.1)

        self._adv_presence_penalty = QDoubleSpinBox()
        self._adv_presence_penalty.setRange(-2.0, 2.0)
        self._adv_presence_penalty.setDecimals(2)
        self._adv_presence_penalty.setSingleStep(0.1)

        self._adv_seed = QSpinBox()
        self._adv_seed.setRange(0, 2_000_000_000)

        self._adv_rows = {
            "temperature": self._make_override_row(self._adv_temperature),
            "top_p": self._make_override_row(self._adv_top_p),
            "max_tokens": self._make_override_row(self._adv_max_tokens),
            "frequency_penalty": self._make_override_row(self._adv_freq_penalty),
            "presence_penalty": self._make_override_row(self._adv_presence_penalty),
            "seed": self._make_override_row(self._adv_seed),
        }
        adv_layout.addRow(t("label_temperature"), self._adv_rows["temperature"][1])
        adv_layout.addRow(t("label_top_p"), self._adv_rows["top_p"][1])
        adv_layout.addRow(t("label_max_tokens"), self._adv_rows["max_tokens"][1])
        adv_layout.addRow(
            t("label_frequency_penalty"), self._adv_rows["frequency_penalty"][1]
        )
        adv_layout.addRow(
            t("label_presence_penalty"), self._adv_rows["presence_penalty"][1]
        )
        adv_layout.addRow(t("label_seed"), self._adv_rows["seed"][1])

        self._adv_extra_body = QTextEdit()
        self._adv_extra_body.setPlaceholderText(
            '{"thinking": {"type": "disabled"}}'
        )
        self._adv_extra_body.setToolTip(t("extra_body_hint"))
        self._adv_extra_body.setFixedHeight(70)
        adv_layout.addRow(t("label_extra_body"), self._adv_extra_body)

        self._adv_extra_headers = QTextEdit()
        self._adv_extra_headers.setPlaceholderText(
            '{"User-Agent": "LiveTranslate/1.0"}'
        )
        self._adv_extra_headers.setToolTip(t("extra_headers_hint"))
        self._adv_extra_headers.setFixedHeight(70)
        adv_layout.addRow(t("label_extra_headers"), self._adv_extra_headers)

        content_layout.addWidget(adv_group)
        root.addWidget(make_scroll_area(content), 1)

        # --- Populate from model_data ---
        if model_data:
            self._name.setText(model_data.get("name", ""))
            self._api_base.setText(model_data.get("api_base", ""))
            self._api_key.setText(model_data.get("api_key", ""))
            self._model.setText(model_data.get("model", ""))
            proxy = model_data.get("proxy", "none")
            if proxy == "system":
                self._proxy_mode.setCurrentIndex(1)
            elif proxy not in ("none", "system") and proxy:
                self._proxy_mode.setCurrentIndex(2)
                self._proxy_url.setText(proxy)
            else:
                self._proxy_mode.setCurrentIndex(0)
            self._no_system_role.setChecked(model_data.get("no_system_role", False))
            style = model_data.get("thinking_style")
            if style is None:
                # Migrate the legacy no_think bool
                style = "auto" if model_data.get("no_think", True) else "off"
            style_idx = self._thinking_style.findData(style)
            if style_idx >= 0:
                self._thinking_style.setCurrentIndex(style_idx)
            self._streaming.setChecked(model_data.get("streaming", True))
            self._json_response.setChecked(model_data.get("json_response", False))
            self._context_turns.setValue(model_data.get("context_turns", 0))
            self._input_price.setValue(model_data.get("input_price", 0))
            self._output_price.setValue(model_data.get("output_price", 0))

            overrides = model_data.get("overrides") or {}
            for key, (cb, _row, widget) in self._adv_rows.items():
                if key in overrides and overrides[key] is not None:
                    cb.setChecked(True)
                    if isinstance(widget, QSpinBox):
                        widget.setValue(int(overrides[key]))
                    else:
                        widget.setValue(float(overrides[key]))
            extra_body = model_data.get("extra_body")
            if extra_body:
                try:
                    self._adv_extra_body.setPlainText(
                        json.dumps(extra_body, ensure_ascii=False, indent=2)
                    )
                except (TypeError, ValueError):
                    pass
            extra_headers = model_data.get("extra_headers")
            if extra_headers:
                try:
                    self._adv_extra_headers.setPlainText(
                        json.dumps(extra_headers, ensure_ascii=False, indent=2)
                    )
                except (TypeError, ValueError):
                    pass

        buttons = QDialogButtonBox(
            QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel
        )
        buttons.accepted.connect(self._on_accept)
        buttons.rejected.connect(self.reject)
        root.addWidget(buttons)
        hint = self.sizeHint()
        self.resize(hint.width(), min(hint.height(), available_screen_height(self)))

    def _make_override_row(self, widget):
        """Build a [checkbox + widget] row that disables the widget when unchecked."""
        cb = QCheckBox(t("override_enable"))
        widget.setEnabled(False)
        cb.toggled.connect(widget.setEnabled)
        row = QWidget()
        h = QHBoxLayout(row)
        h.setContentsMargins(0, 0, 0, 0)
        h.addWidget(cb)
        h.addWidget(widget, 1)
        return cb, row, widget

    def _on_proxy_mode_changed(self, index):
        self._proxy_url.setEnabled(index == 2)

    def _parse_extra_body(self):
        """Return (ok, data_or_error_msg). Empty text → (True, None)."""
        text = self._adv_extra_body.toPlainText().strip()
        if not text:
            return True, None
        try:
            data = json.loads(text)
        except json.JSONDecodeError as e:
            return False, f"{e}"
        if not isinstance(data, dict):
            return False, "extra_body must be a JSON object"
        return True, data

    def _parse_extra_headers(self):
        """Return (ok, data_or_error_msg). Empty text → (True, None)."""
        from translator import validate_extra_headers

        text = self._adv_extra_headers.toPlainText().strip()
        if not text:
            return True, None
        try:
            data = json.loads(text)
        except json.JSONDecodeError as e:
            return False, f"{e}"
        ok, result = validate_extra_headers(data)
        if not ok:
            return False, result
        return True, result or None

    def _on_accept(self):
        ok, _ = self._parse_extra_body()
        if not ok:
            QMessageBox.warning(
                self, t("error_title"), t("extra_body_invalid")
            )
            return
        ok, _ = self._parse_extra_headers()
        if not ok:
            QMessageBox.warning(
                self, t("error_title"), t("extra_headers_invalid")
            )
            return
        self.accept()

    def get_data(self) -> dict:
        proxy_idx = self._proxy_mode.currentIndex()
        if proxy_idx == 1:
            proxy = "system"
        elif proxy_idx == 2:
            proxy = self._proxy_url.text().strip() or "none"
        else:
            proxy = "none"
        result = {
            "name": self._name.text().strip(),
            "api_base": self._api_base.text().strip(),
            "api_key": self._api_key.text().strip(),
            "model": self._model.text().strip(),
            "proxy": proxy,
        }
        if self._no_system_role.isChecked():
            result["no_system_role"] = True
        thinking_style = self._thinking_style.currentData()
        if thinking_style != "auto":
            result["thinking_style"] = thinking_style
        if not self._streaming.isChecked():
            result["streaming"] = False
        if self._json_response.isChecked():
            result["json_response"] = True
        if self._context_turns.value() > 0:
            result["context_turns"] = self._context_turns.value()
        if self._input_price.value() > 0:
            result["input_price"] = self._input_price.value()
        if self._output_price.value() > 0:
            result["output_price"] = self._output_price.value()

        overrides = {}
        for key, (cb, _row, widget) in self._adv_rows.items():
            if cb.isChecked():
                val = widget.value()
                if isinstance(widget, QDoubleSpinBox):
                    val = round(val, 2)
                overrides[key] = val
        if overrides:
            result["overrides"] = overrides

        ok, data = self._parse_extra_body()
        if ok and data:
            result["extra_body"] = data
        ok, headers_data = self._parse_extra_headers()
        if ok and headers_data:
            result["extra_headers"] = headers_data
        return result


_I18N_DIR = Path(__file__).parent / "i18n"


def _changelog_to_html(text: str) -> str:
    """Convert CHANGELOG.md subset to HTML (headings, bold, lists)."""
    lines = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("### "):
            lines.append(f"<h3>{stripped[4:]}</h3>")
        elif stripped.startswith("## "):
            lines.append(f"<h2>{stripped[3:]}</h2>")
        elif stripped.startswith("# "):
            continue  # skip file title
        elif stripped.startswith("- "):
            item = stripped[2:]
            item = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", item)
            item = re.sub(r"`(.+?)`", r"<code>\1</code>", item)
            lines.append(f"<li>{item}</li>")
        elif stripped:
            lines.append(f"<p>{stripped}</p>")
    return "\n".join(lines)


def _load_latest_changelog() -> tuple[str, str]:
    """Return (first_h2_title, html) for the latest changelog. Uses i18n lang."""
    from i18n import get_lang
    lang = get_lang()
    path = _I18N_DIR / f"CHANGELOG_{lang}.md"
    if not path.exists():
        path = _I18N_DIR / "CHANGELOG_en.md"
    if not path.exists():
        return "", ""
    text = path.read_text("utf-8")
    # First H2 (## date) is the latest entry and serves as the tracking key
    m = re.search(r"^## (.+)$", text, re.MULTILINE)
    if not m:
        return "", ""
    title = m.group(1).strip()
    # Drop the top-level file heading (# Title) — keep everything from first H2 onwards
    body = text[m.start():]
    return title, _changelog_to_html(body)


