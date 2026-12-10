import type { LocalInferenceApi, PerkosApi } from '../../shared/contract'

declare global {
  interface Window {
    runtimeInference?: LocalInferenceApi
    runtimeSpeech?: import('../../shared/speech').SpeechApi
    perkos: PerkosApi
  }
}
