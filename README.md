# LiveTranslate (Enhanced Fork)

**English** | [中文](README_zh.md)

An actively enhanced fork of [TheDeathDragon/LiveTranslate](https://github.com/TheDeathDragon/LiveTranslate) — a real-time Windows audio translation and live speech-to-speech dubbing tool. It captures **a specific Edge browser tab** or system audio (WASAPI loopback) plus optional microphone input, runs low-latency VAD + multi-engine ASR, translates via streaming LLM APIs, and outputs **transparent floating subtitles alongside real-time TTS voice playback**.

Ideal for watching foreign livestreams, videos, anime, online meetings, and voice conversations — no player modifications required.

![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-blue)
![Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078d4)
![License](https://img.shields.io/badge/License-MIT-green)

## Key Enhancements in This Fork

- **Pluggable Real-Time TTS Voice Output (Multi-Provider + Voice/Model Hot-Switch)**
  - **DeepSeek TTS** (`POST /v1/tools/tts` streaming 24kHz PCM, `Stella` / `Tide` voices, optional same-origin translation API key reuse);
  - **Fish Audio** (`s3-pro` / `s3-pro-free` / `s2.1-pro` / `s2-pro` / `drama-3` / `s1` live model switcher, **one-click account voice discovery** with human-readable titles, and context-aware inline emotion/tone cues);
  - **OpenAI-Compatible TTS** (`/audio/speech` for OpenAI, SiliconFlow, GPT-SoVITS, Fish-Speech, Kokoro, IndexTTS, etc.) and **Local HTTP TTS**;
  - Bounded playback queue policies (`drop_oldest`, `interrupt`, `keep_all`), selectable WASAPI output device, volume (0%–200%), speech rate (0.7×–1.6×), optional **audio-synced subtitle display**, and a **WASAPI loopback echo guard**.
- **Edge Single-Tab Audio Capture + Automatic TTS Tab Mute**
  - Ships with a lightweight local Manifest V3 extension (`edge_tab_extension/`) using `AudioWorklet` over localhost WebSocket (`127.0.0.1:8799`, zero external telemetry);
  - Captures audio from only the selected browser tab without mixing in system notifications or other apps;
  - **Automatic Mute Sync**: when live TTS is enabled, the captured tab is muted locally for you while full-volume audio continues streaming to VAD/ASR/Translation; pausing, disabling TTS, or exiting automatically restores tab sound. See [README_EDGE_TAB.md](README_EDGE_TAB.md).
- **New VAD & ASR Backends + Low-Voice / Whisper Optimization**
  - Added **Whisper-VAD (ONNX)** background batched VAD backend, plus Silero energy-assisted fallback and lightweight AGC for soft/whispered speech;
  - Added **Kotoba-Whisper v2.2** (Japanese long-form ASR) alongside `faster-whisper`, `FunASR (SenseVoice / FunASR Nano)`, `Anime-Whisper`, and `Remote Whisper`;
  - Fixed unintended ASR worker restarts when toggling unrelated settings while ASR is busy.
- **Translation Performance & Custom App Icon**
  - Added repeat-utterance caching, streaming UI throttling, refined thinking-mode toggles, and a custom multi-resolution desktop/window/tray icon.

## Requirements

- **OS**: Windows 10 / 11 (64-bit)
- **Python**: 3.10–3.12 (not required if using the portable Release zip)
- **GPU** (recommended): NVIDIA + CUDA 12.6 (Blackwell / RTX 50xx uses CUDA 12.8; CPU-only also works)
- **Network**: Access to your translation API and cloud TTS API (local models/TTS work offline)

---

## Quick Start

### Portable Build (Recommended — No Python Required)

1. Download the latest **`LiveTranslate-portable-*.zip`** from [Releases](https://github.com/Dlinsheng/LiveTranslate/releases).
2. Extract to a folder (e.g., `D:\LiveTranslate`).
3. Double-click **`start.bat`** — first launch automatically downloads portable Python 3.12 via bundled `uv` and installs GPU-aware PyTorch and all dependencies locally inside the folder.

### From Source

```bash
git clone https://github.com/Dlinsheng/LiveTranslate.git
cd LiveTranslate
```

Double-click **`install.bat`** to set up `.venv`, then double-click **`start.bat`** to launch.

<details>
<summary>Manual install</summary>

```bash
python -m venv .venv
.venv\Scripts\activate

# PyTorch (choose one)
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu126  # CUDA 12.6
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu128  # CUDA 12.8 (RTX 50xx)
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cpu    # CPU only

# Dependencies
pip install -r requirements.txt
pip install "yasbd-lib>=0.15,<1.0"

# Launch
.venv\Scripts\python.exe main.py
```

</details>

---

## Usage Guide

1. **First Launch & Translation API**: Complete the setup wizard (choose ModelScope or HuggingFace), then add any OpenAI-compatible API in **Settings → Translation**.
2. **Edge Tab Audio Capture** (recommended for TTS mode):
   - Open `edge://extensions`, enable **Developer mode**, click **Load unpacked**, and select `edge_tab_extension/`.
   - In **Settings → VAD / ASR**, switch **Audio Source** to **Edge Tab Audio**.
   - Click the extension icon in Edge, choose your video/stream tab, and click **Start Capture**.
3. **Real-Time TTS Output**:
   - Open **Settings → TTS** to configure **DeepSeek TTS**, **Fish Audio** (click **Fetch account voices** to load all trained voices automatically, and hot-switch models like `s3-pro` / `drama-3`), **OpenAI-compatible TTS**, or **Local HTTP TTS**.
   - Click **Test TTS** to verify playback.
   - Enable **Mute the captured Edge tab while live TTS is enabled**, then toggle **`TTS`** from the overlay bar or tray menu.

## Architecture

```text
System Audio (WASAPI 32ms) / Edge Tab Audio (AudioWorklet → WS 127.0.0.1:8799)
    ↓ (+ optional mic mix-in)
VAD (Silero / Whisper-VAD ONNX)
    ↓
ASR (faster-whisper / FunASR / Anime-Whisper / Kotoba-Whisper / Remote)
    ↓
Streaming LLM Translation (OpenAI-compatible API)
    ├──→ Floating Overlay / Standalone Subtitle Window
    └──→ Pluggable TTS Engine (DeepSeek / Fish Audio / OpenAI-compat / Local HTTP) → WASAPI Output
         └──(when active)→ Bidirectional WS mute control to Edge extension
```

## Acknowledgements

- [TheDeathDragon/LiveTranslate](https://github.com/TheDeathDragon/LiveTranslate) — Original upstream project
- [faster-whisper](https://github.com/SYSTRAN/faster-whisper), [FunASR](https://github.com/modelscope/FunASR), [Anime-Whisper](https://huggingface.co/litagin/anime-whisper), [Kotoba-Whisper](https://huggingface.co/kotoba-tech/kotoba-whisper-v2.2), [Silero VAD](https://github.com/snakers4/silero-vad)
- [DeepSeek TTS](https://api-docs.deepseek.com/) & [Fish Audio](https://docs.fish.audio/)

## License

[MIT License](LICENSE)
