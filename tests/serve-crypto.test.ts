import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('stops serve before opening its data directory when ML-KEM is unavailable', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'perkos-serve-crypto-'))
  const data = join(temporary, 'data')
  const withoutMlKem = `
    import crypto from 'node:crypto';
    import { syncBuiltinESMExports } from 'node:module';
    const generate = crypto.generateKeyPairSync;
    crypto.generateKeyPairSync = (type, ...options) => {
      if (type === 'ml-kem-768') throw new Error('Unsupported key type');
      return generate(type, ...options);
    };
    syncBuiltinESMExports();
  `
  try {
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(withoutMlKem), '--import', 'tsx', 'src/server/index.ts'], {
      encoding: 'utf8', env: { ...process.env, PERKOS_DATA_DIR: data, PERKOS_PORT: '0' }, timeout: 5_000,
    })
    expect(result.status, result.stderr).toBe(1)
    expect(result.stderr).toContain('PerkOS Runtime requires ML-KEM-768. Install Node.js 24.22.1 or later with ML-KEM support.')
    expect(existsSync(data)).toBe(false)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
})
