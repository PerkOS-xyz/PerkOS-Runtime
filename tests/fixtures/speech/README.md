Local speech fixtures, used without a microphone or network:

- `speech.wav`: mono PCM16 at 16 kHz, from `test_wavs/0.wav` in the pinned model repository, revision `65176e2deb88badc814a94058666cadccc29b61c`.
  Source: https://huggingface.co/csukuangfj/sherpa-onnx-whisper-tiny
- `silero_vad.onnx`: detector from the official sherpa-onnx model release. SHA-256 is pinned in `src/main/speech-core.ts`.
  Source: https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx
  Silero VAD is MIT licensed: https://github.com/snakers4/silero-vad/blob/master/LICENSE

The detector fixture is kept here so ordinary tests are offline and exercise real speech cuts.
