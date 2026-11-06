import type { PerkosApi } from '../../shared/contract'

declare global {
  interface Window {
    perkos: PerkosApi
  }
}
