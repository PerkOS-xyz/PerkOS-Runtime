import type { PerkosApi } from '../../shared/contract'

declare global {
  interface Window {
    runtimeSpeech?: import('../../shared/speech').SpeechApi
    perkos: PerkosApi
  }
}
