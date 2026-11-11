// The capture context runs at 16 kHz. Batch four render quanta per IPC frame.
class MicrophonePcm extends AudioWorkletProcessor {
  buffer = new Float32Array(512)
  offset = 0
  process(inputs) {
    const input = inputs[0]?.[0]
    if (input) for (const sample of input) {
      this.buffer[this.offset++] = sample
      if (this.offset === 512) {
        this.port.postMessage(this.buffer)
        this.offset = 0
      }
    }
    return true
  }
}
registerProcessor('microphone-pcm', MicrophonePcm)
