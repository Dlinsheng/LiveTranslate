// LiveTranslate Edge Tab Audio — AudioWorklet 处理器
// 运行在浏览器音频线程：不受页面主线程（WebSocket/UI/GC）抖动影响，
// 保证送入识别管线的 PCM 连续、无断音。
// 输入：ctxCap(16kHz) 的多声道流；输出：16kHz 单声道 Float32Array，
// 每攒够 1024 采样（64ms）post 一次（transferable），降低 WS 消息频率。

const BLOCK = 1024;

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._acc = new Float32Array(BLOCK);
    this._fill = 0;
  }

  _mix(input) {
    const ch = input.length;
    if (!ch || !input[0] || !input[0].length) return null;
    const n = input[0].length;
    const mono = new Float32Array(n);
    for (let c = 0; c < ch; c++) {
      const d = input[c];
      if (!d || d.length !== n) continue;
      for (let i = 0; i < n; i++) mono[i] += d[i];
    }
    if (ch > 1) {
      for (let i = 0; i < n; i++) mono[i] /= ch;
    }
    return mono;
  }

  process(inputs) {
    const mono = this._mix(inputs[0]);
    if (mono) {
      let off = 0;
      const n = mono.length;
      while (off < n) {
        const take = Math.min(n - off, BLOCK - this._fill);
        this._acc.set(mono.subarray(off, off + take), this._fill);
        this._fill += take;
        off += take;
        if (this._fill >= BLOCK) {
          // transferable 传输，避免主线程额外拷贝
          this.port.postMessage(this._acc.buffer, [this._acc.buffer]);
          this._acc = new Float32Array(BLOCK);
          this._fill = 0;
        }
      }
    }
    return true; // 保持处理器存活（静音期继续拉取，静音也会被送出）
  }
}

registerProcessor("capture-processor", CaptureProcessor);