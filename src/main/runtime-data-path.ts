import { join, resolve } from 'node:path'

export function runtimeDataPaths(appData: string, override: string | undefined): { dataDir: string; electronDir: string } {
  // Electron's appData incorporates the platform default and Linux's XDG_CONFIG_HOME.
  // The stable data directory predates the PerkOS app display name.
  const dataDir = resolve(override ?? join(appData, 'PerkOS Bot', 'data'))
  return { dataDir, electronDir: join(dataDir, 'electron') }
}
