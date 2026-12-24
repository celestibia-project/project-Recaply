import createRNNWasmModule from './vendor/rnnoise.js';

const FRAME_SIZE = 480; // 10ms @ 48kHz
const PCM_SCALE = 32768;
const VAD_OPEN = 0.45;
const VAD_CLOSE = 0.28;
const HOLD_FRAMES = 60; // 600ms natural speech tail so words are never clipped

class RnnoiseWorkletProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.ready = false;
    this.destroyed = false;
    this.enabled = true;
    this.wasm = null;
    this.denoiseState = 0;
    this.pcmPtr = 0;
    this.pcmIndex = 0;

    this.inQueue = new Float32Array(FRAME_SIZE * 4);
    this.inLen = 0;
    this.outQueue = new Float32Array(FRAME_SIZE * 4);
    this.outLen = 0;

    this.holdRemaining = 0;
    this.currentGain = 0;

    this.port.onmessage = (evt) => {
      const msg = evt.data || {};
      if (msg.type === 'SET_ENABLED') {
        this.enabled = Boolean(msg.enabled);
      } else if (msg.type === 'DESTROY') {
        this.cleanup();
      }
    };

    const wasmBinary = options?.processorOptions?.wasmBinary;
    if (wasmBinary) {
      this.initWasm(wasmBinary);
    }
  }

  async initWasm(wasmBinary) {
    try {
      const mod = await createRNNWasmModule({ wasmBinary: new Uint8Array(wasmBinary) });
      if (this.destroyed) return;
      this.wasm = mod;
      this.denoiseState = mod._rnnoise_create();
      this.pcmPtr = mod._malloc(FRAME_SIZE * 4);
      this.pcmIndex = this.pcmPtr >> 2;
      this.ready = true;
      this.port.postMessage({ type: 'READY', ok: true });
    } catch (err) {
      this.ready = false;
      this.port.postMessage({ type: 'READY', ok: false, error: err?.message || String(err) });
    }
  }

  cleanup() {
    this.destroyed = true;
    this.ready = false;
    if (this.wasm) {
      try {
        if (this.pcmPtr) this.wasm._free(this.pcmPtr);
        if (this.denoiseState) this.wasm._rnnoise_destroy(this.denoiseState);
      } catch {
        // ignore cleanup error
      }
      this.pcmPtr = 0;
      this.denoiseState = 0;
      this.wasm = null;
    }
  }

  processFrame() {
    const heap = this.wasm.HEAPF32;
    const base = this.pcmIndex;

    for (let i = 0; i < FRAME_SIZE; i++) {
      heap[base + i] = this.inQueue[i] * PCM_SCALE;
    }

    // Shift input queue left by FRAME_SIZE
    this.inLen -= FRAME_SIZE;
    if (this.inLen > 0) {
      this.inQueue.copyWithin(0, FRAME_SIZE, FRAME_SIZE + this.inLen);
    }

    const vad = this.wasm._rnnoise_process_frame(this.denoiseState, this.pcmPtr, this.pcmPtr);

    let targetGain = 0;
    if (vad >= VAD_OPEN) {
      this.holdRemaining = HOLD_FRAMES;
      targetGain = 1.0;
    } else if (this.holdRemaining > 0) {
      this.holdRemaining -= 1;
      targetGain = 1.0;
    } else if (vad >= VAD_CLOSE) {
      targetGain = 0.65;
    } else {
      targetGain = 0.0;
    }

    // Smooth per-sample gain envelope (fast attack, gentle release)
    const attackAlpha = 0.012;
    const releaseAlpha = 0.0018;
    const outStart = this.outLen;

    for (let i = 0; i < FRAME_SIZE; i++) {
      const alpha = targetGain > this.currentGain ? attackAlpha : releaseAlpha;
      this.currentGain += (targetGain - this.currentGain) * alpha;
      this.outQueue[outStart + i] = (heap[base + i] / PCM_SCALE) * this.currentGain;
    }
    this.outLen += FRAME_SIZE;
  }

  process(inputs, outputs) {
    if (this.destroyed) return false;
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!output) return true;

    if (!input || input.length === 0) {
      output.fill(0);
      return true;
    }

    if (!this.ready || !this.enabled) {
      output.set(input);
      return true;
    }

    // Append incoming quantum (128 samples) to input queue
    if (this.inLen + input.length <= this.inQueue.length) {
      this.inQueue.set(input, this.inLen);
      this.inLen += input.length;
    }

    while (this.inLen >= FRAME_SIZE && this.outLen + FRAME_SIZE <= this.outQueue.length) {
      this.processFrame();
    }

    if (this.outLen >= output.length) {
      output.set(this.outQueue.subarray(0, output.length));
      this.outLen -= output.length;
      if (this.outLen > 0) {
        this.outQueue.copyWithin(0, output.length, output.length + this.outLen);
      }
    } else {
      output.fill(0);
    }

    return true;
  }
}

registerProcessor('recaply-rnnoise-processor', RnnoiseWorkletProcessor);
