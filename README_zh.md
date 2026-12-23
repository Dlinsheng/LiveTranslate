# LiveTranslate（增强分支）

[English](README.md) | **中文**

基于 [TheDeathDragon/LiveTranslate](https://github.com/TheDeathDragon/LiveTranslate) 持续维护与深度增强的 **Windows 实时音频翻译 & 实时语音同传工具**。支持捕获**指定 Edge 浏览器标签页音频**或系统音频（WASAPI Loopback）与麦克风输入，经低延迟 VAD + 多引擎 ASR 识别后调用 LLM 流式翻译，并同步以**透明悬浮字幕 + 实时 TTS 语音配音**呈现。

适用于观看外语直播、YouTube/Twitch 视频、番剧、在线会议与语音对话——无需改造播放器，开箱即用。

![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-blue)
![Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078d4)
![License](https://img.shields.io/badge/License-MIT-green)

## 本分支核心新增与增强

相较于上游原版，本分支重点补充并打磨了以下能力：

- **实时 TTS 语音输出（插件式多引擎 + 音色/模型热切换）**
  - 内置 **DeepSeek TTS**（`POST /v1/tools/tts` 流式 24kHz PCM，内置 `Stella（女声）` / `Tide（男声）`，支持一键复用同源 DeepSeek 翻译密钥）；
  - 内置 **Fish Audio**（支持 `s3-pro` / `s3-pro-free` / `s2.1-pro` / `s2-pro` / `drama-3` / `s1` 模型热切换、**一键自动拉取账号下全部已训练音色并显示中文名**、以及结合前文语境与标点的情感/语气标签控制）；
  - 内置 **OpenAI 兼容语音**（`/audio/speech`，适配 OpenAI / 硅基流动 / GPT-SoVITS / Fish-Speech / Kokoro / IndexTTS 等云端或本地服务）与 **通用本地 HTTP TTS**；
  - 播放控制完善：支持指定输出设备、音量（0%–200%）、语速（0.7×–1.6×）、防积压队列策略（丢弃旧句追进度 / 新句打断旧句 / 顺序完整播报）、**音画同步模式**（等待首包音频就绪再刷新独立字幕窗）以及系统回环模式下的**防回声自录保护**。
- **Edge 浏览器单标签页音频捕获（v1.1.0）+ TTS 自动静音原声**
  - 附带轻量本地 Manifest V3 扩展（`edge_tab_extension/`，基于 `AudioWorklet` 无断音采集，仅通过 `127.0.0.1` 本机通信、无任何外网请求）；
  - 只捕获指定网页标签页的音频，彻底隔离系统通知音、聊天软件和其他标签页的干扰；回放采用输出设备默认采样率（通常为 48kHz），与 16kHz 单声道 ASR 采集管线完全独立；
  - 新增扩展内独立回放控制：支持 **0%–150% 耳机音量调节**（0–100% 纯增益直通，101–150% 启用 2x 过采样软限幅防爆音）、默认 **Web Audio 低延迟直出** + 可选 **媒体元素兼容模式**、**指定输出设备（`sinkId`）与拔出自动回退**，以及仅用于解锁设备名称的独立授权页（`permissions.html`）；
  - **同传静音联动**：开启 TTS 朗读后，自动将正在捕获的标签页对你静音，同时采集通道保持 100% 原音量送入 VAD/ASR/翻译，耳机里只听实时配音；暂停、关闭 TTS 或退出程序自动恢复原声。详见 [README_EDGE_TAB.md](README_EDGE_TAB.md)。
- **新 VAD 与新 ASR 引擎 + 轻声/低语专项优化**
  - 新增 **Whisper-VAD（ONNX）** 后台批推理 VAD 后端，并强化 Silero VAD 的能量辅助门限与轻量 AGC 自动增益，显著改善轻声、低语和远场人声的漏识别问题；
  - 新增 **Kotoba-Whisper v2.2**（日语长语音微调版）ASR 引擎，与 `faster-whisper`、`FunASR（SenseVoice / FunASR Nano）`、`Anime-Whisper`、`Remote Whisper` 并列自由切换；
  - 优化增量 ASR 节奏、修复修改非 ASR 设置时误重启正在运行的 ASR 进程的问题。
- **翻译提速、OpenCode 兼容与无黑框启动**
  - 翻译层增加重复句 0ms 缓存、流式渲染节流、更细致的思考模式控制、`opencode.ai` 请求头自动补全与模型级自定义 `extra_headers (JSON)`；
  - `start.bat` 默认通过 `pythonw.exe` 无控制台窗口静默启动（需要排错时可运行 `start.bat --console`），日志持久保存在 `logs/` 并支持从系统托盘随时查看；
  - 配备全新高清透明多尺寸应用图标，桌面快捷方式、窗口标题栏与右下角系统托盘图标统一同步。

## 完整功能特性

- **全链路实时同传**：系统音频 / Edge 单标签页音频 → VAD → ASR → LLM 流式翻译 → 悬浮字幕 + 实时 TTS 语音
- **5 大 ASR 引擎**：`faster-whisper`、`FunASR（SenseVoice / FunASR Nano）`、`Anime-Whisper`、`Kotoba-Whisper v2.2`、`Remote Whisper`（远程 GPU 识别见 [REMOTE_ASR.md](REMOTE_ASR.md)）
- **双 VAD 引擎**：Silero VAD（32ms 低延迟 + 能量兜底）与 Whisper-VAD（ONNX 后台批推理）
- **任意 OpenAI 兼容翻译 API**：DeepSeek、Qwen、Grok、GPT、Ollama、LM Studio、vLLM 等，支持流式输出、JSON 结构化输出、上下文记忆、思考开关与内置基准测试
- **多引擎实时 TTS**：DeepSeek TTS、Fish Audio（含自动拉取账号音色与模型热切换）、OpenAI 兼容接口、本地 HTTP TTS
- **透明悬浮窗 & 独立字幕窗**：始终置顶、鼠标穿透、自由拖拽、14 套配色主题、悬浮栏一键切换 TTS

## 系统要求

- **操作系统**：Windows 10 / 11（64 位）
- **Python**：3.10–3.12（下载 Releases 绿色便携版则无需预装 Python）
- **显卡**（推荐）：NVIDIA 显卡 + CUDA 12.6（RTX 50 系列等 Blackwell 架构自动使用 CUDA 12.8；无独显亦可 CPU 运行）
- **网络**：需访问所选翻译 API 与云端 TTS API（本地模型/本地 TTS 可离线使用）

---

## 快速开始

### 方式一：下载绿色便携版（推荐，免装 Python）

1. 前往本仓库 [Releases 页面](https://github.com/Dlinsheng/LiveTranslate/releases) 下载最新的 **`LiveTranslate-portable-*.zip`**。
2. 解压到任意不含特殊符号的目录（建议放非系统盘，例如 `D:\LiveTranslate`）。
3. 双击 **`start.bat`** 启动：
   - 首次运行会自动通过内置 `uv` 下载便携版 Python 3.12 并按显卡型号安装对应版本 PyTorch 与全部依赖（全部保存在当前目录内，不污染系统盘）；
   - 安装完成后自动打开主界面；后续双击 **`start.bat`** 默认通过 `pythonw.exe` **无黑框启动**（不保留控制台窗口）；
   - 如需查看控制台输出进行排错，可在终端运行 **`start.bat --console`**。运行日志均会自动保存在 `logs/` 目录，也可右键右下角系统托盘图标点击 **「显示日志」** 随时查看。

### 方式二：从源码运行

```bash
git clone https://github.com/Dlinsheng/LiveTranslate.git
cd LiveTranslate
```

双击 **`install.bat`** 一键创建 `.venv` 虚拟环境并安装依赖，完成后双击 **`start.bat`** 即可无黑框启动（默认使用 `pythonw.exe`；需排错时运行 **`start.bat --console`**，日志保存在 `logs/` 且可在托盘菜单 **「显示日志」** 中查看）。

<details>
<summary>手动命令行安装</summary>

```bash
python -m venv .venv
.venv\Scripts\activate

# 安装 PyTorch（按显卡三选一）
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu126  # NVIDIA CUDA 12.6
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu128  # RTX 50 系列 CUDA 12.8
pip install torch torchaudio --index-url https://download.pytorch.org/whl/cpu    # 仅 CPU

# 安装其余依赖
pip install -r requirements.txt
pip install "yasbd-lib>=0.15,<1.0"

# 启动
.venv\Scripts\python.exe main.py
```

</details>

---

## 使用指南

### 1. 首次启动与翻译 API 配置

1. 首次打开会弹出设置向导：选择模型下载源（国内推荐 **ModelScope**，海外可选 **HuggingFace**），自动下载基础 VAD / ASR 模型。
2. 打开 **设置 → 翻译** 标签页，点击「添加」填入任意 OpenAI 兼容 API（如 DeepSeek、Qwen、本地 LM Studio / Ollama）：

| 参数 | 示例 |
| :--- | :--- |
| API 地址 | `https://api.deepseek.com/v1` |
| API 密钥 | 你自己的密钥 |
| 模型名 | `deepseek-chat` |
| 代理 | `无代理` / `系统代理` / 自定义代理地址 |

- **OpenCode（`opencode.ai` / OpenCode Go 与 Zen）自动兼容**：当 API 地址位于 `opencode.ai` 或 `*.opencode.ai` 域名下时，程序会自动附加 `User-Agent` 与稳定的 `x-opencode-session` 请求头；当「禁用思考」保持默认的 **自动识别供应商** 时，非 DeepSeek/GLM 模型会自动映射为 `openai` 风格（`reasoning_effort=none`），DeepSeek/GLM 模型仍保留嵌套的 DeepSeek 风格参数。
- **自定义 `extra_headers (JSON)`**：在「编辑模型 → 高级参数」中可填写 JSON 对象以补充或覆盖 HTTP 请求头（内置合法性校验，仅接受符合规范的 ASCII 请求头名称与字符串值，并拒绝 `Authorization`、`Host`、`Content-Length`、`Transfer-Encoding`、`Connection` 等保留/冲突请求头，鉴权请统一使用「API 密钥」字段）。**隐私提醒**：切勿将真实 API Key 或敏感自定义请求头写入 `config.yaml` 或提交至公开仓库。

### 2. 配置 Edge 标签页音频捕获（v1.1.0，推荐搭配 TTS 使用）

仅捕获指定网页标签页声音，避免系统提示音和其他软件干扰（详细原理、输出设备授权与排错见 [README_EDGE_TAB.md](README_EDGE_TAB.md)）：

1. 打开 Edge 浏览器，地址栏访问 `edge://extensions`，开启左下角 **「开发人员模式」**。
2. 点击 **「加载解压缩的扩展」**，选择本软件目录下的 **`edge_tab_extension`** 文件夹。（**升级更新后**，请务必在 `edge://extensions` 卡片上点击 **「重新加载」** 使新版扩展生效。）
3. 在 LiveTranslate **设置 → VAD / ASR** 页中，将「音频来源」切换为 **「Edge 标签页音频（仅所选标签页）」**。
4. 打开外语视频/直播标签页，点击 Edge 工具栏上的 **LiveTranslate Edge Tab Audio** 图标（或按 `Ctrl+Shift+Y`），选中目标标签页，可按需调节 **耳机音量（0%–150%）**、**输出管线**（默认 Web Audio 直出 / 媒体元素兼容模式）与 **输出设备**，点击 **「开始捕获」** 即可。
   - 扩展回放使用输出设备的默认采样率（通常为 48kHz），与 16kHz 单声道 ASR 采集完全独立。如需在弹窗中显示具名输出设备列表，点击 **「读取设备」** 打开独立授权页（`permissions.html`）授予麦克风权限（仅用于解锁浏览器设备名称，授权后立即关闭临时音轨、绝不录音，随时可在 Edge 权限设置中撤销）。

### 3. 开启实时 TTS 语音朗读（中文同声传译）

打开 **设置 → 语音朗读** 标签页：

1. **选择或添加 TTS 引擎**（双击列表切换当前启用引擎）：
   - **DeepSeek 语音**：默认已内置，填写 DeepSeek API Key（或勾选「复用同源翻译服务的 API 密钥」），可选 `Stella（女声）` / `Tide（男声）`。
   - **Fish Audio 语音**：点击「添加」→ 服务提供方选 **Fish Audio 语音** → 填入你的 Fish Audio API Key → 点击 **「拉取账号音色」** 即可自动识别并列出账号下全部音色；主面板可直接热切换 **音色** 与 **Fish Audio 模型**（`s3-pro` / `drama-3` / `s2.1-pro` 等），编辑页可调整「情感与语气」（默认自动结合上下文）。
   - **OpenAI 兼容 / 本地 HTTP 语音**：填写接口地址（如本地 GPT-SoVITS / Fish-Speech / Kokoro 服务地址）、模型名与音色 ID 即可接入。
2. 点击 **「试听语音」** 确认发声正常。
3. 勾选 **「实时朗读开启时将正在采集的 Edge 标签页静音」**，然后点击悬浮窗顶栏的 **`TTS`** 按钮（或托盘菜单中的 `TTS`）即可一键进入「原声静音 + 实时中文配音 + 字幕同步」模式。

> 提示：若使用「系统音频」模式开启 TTS，建议保持勾选 **「朗读时暂时屏蔽系统声音采集，防止回录」**，或将 TTS 播放设备设为独立耳机/虚拟声卡，避免回声循环。

### 4. ASR 与 VAD 引擎选择建议

- **多语种通用 / 追求速度**：`FunASR (SenseVoice)` + `Silero VAD`
- **日语番剧 / 直播 / 轻声场景**：`Anime-Whisper` 或 `Kotoba-Whisper v2.2` + `Whisper-VAD (ONNX)`
- **欧美英语 / 混合长句**：`Whisper (faster-whisper)` + `Silero VAD`

---

## 项目架构

```text
系统音频 (WASAPI 32ms) / Edge 标签页音频 (AudioWorklet → WS 127.0.0.1:8799)
    ↓ (+ 可选麦克风混音)
VAD (Silero / Whisper-VAD ONNX)
    ↓
ASR (faster-whisper / FunASR / Anime-Whisper / Kotoba-Whisper / Remote)
    ↓
LLM 流式翻译 (OpenAI 兼容 API + 重复句缓存)
    ├──→ 悬浮聊天窗 / 独立透明字幕窗
    └──→ 实时 TTS 引擎 (DeepSeek / Fish Audio / OpenAI 兼容 / 本地 HTTP) → WASAPI 输出
         └──(开启时)→ 反向 WebSocket 指令自动静音 Edge 标签页原声
```

```text
LiveTranslate/
├── main.py                  主入口、全链路管线编排、托盘与快捷联动
├── audio_capture.py         WASAPI 回环 + 麦克风混音 + AGC + 防回声门控
├── edge_tab_capture.py      本机双向 RFC6455 WebSocket 服务端（收 PCM / 发静音指令）
├── edge_tab_extension/      Edge Manifest V3 单标签页捕获扩展（AudioWorklet）
├── vad_processor.py         Silero VAD 与能量辅助门限
├── vad_whisper_onnx.py      Whisper-VAD (ONNX) 后台批推理后端
├── asr_worker.py            独立 ASR 子进程调度
├── asr_engine.py            faster-whisper 后端
├── asr_funasr.py            FunASR（SenseVoice / FunASR Nano）后端
├── asr_anime_whisper.py     Anime-Whisper 日语后端
├── asr_kotoba_whisper.py    Kotoba-Whisper v2.2 日语后端
├── asr_remote.py            远程 Whisper 客户端（配合 asr_server.py）
├── translator.py            OpenAI 兼容流式翻译器
├── tts_engine.py            插件式 TTS 引擎（DeepSeek / Fish Audio / OpenAI 兼容 / 本地 HTTP）与 WASAPI 播放管理
├── control_panel.py         设置与监控面板（含语音朗读配置页）
├── dialogs.py               首次向导、模型下载、翻译与 TTS 配置弹窗
├── subtitle_overlay.py      透明悬浮聊天窗（含 TTS 快捷开关）
├── subtitle_window.py       独立双语字幕窗（支持与语音同步刷新）
├── model_manager.py         模型下载源与缓存管理
├── config.yaml              默认配置模板（不含任何个人密钥）
└── tests/                   自动化单元测试套件（含 test_tts.py）
```

## 致谢

- [TheDeathDragon/LiveTranslate](https://github.com/TheDeathDragon/LiveTranslate) — 原始项目基础架构
- [faster-whisper](https://github.com/SYSTRAN/faster-whisper) — CTranslate2 Whisper 推理
- [FunASR](https://github.com/modelscope/FunASR) — SenseVoice / FunASR Nano
- [Anime-Whisper](https://huggingface.co/litagin/anime-whisper) & [Kotoba-Whisper](https://huggingface.co/kotoba-tech/kotoba-whisper-v2.2) — 日语专项语音识别
- [Silero VAD](https://github.com/snakers4/silero-vad) — 轻量语音活动检测
- [DeepSeek TTS](https://api-docs.deepseek.com/) & [Fish Audio](https://docs.fish.audio/) — 云端流式语音合成能力支持

## 开源协议

[MIT License](LICENSE)
