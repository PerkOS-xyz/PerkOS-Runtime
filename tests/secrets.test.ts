import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { Secrets, type SecretBox } from '../src/main/core/secrets'

it('keeps the stored credential when replacing or deleting it fails on disk', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-secret-'))
  const ctx = new Context()
  const box: SecretBox = {
    available: async () => true,
    encrypt: async value => Buffer.from(value),
    decrypt: async data => data.toString(),
  }
  try {
    await ctx.plugin(Secrets, { dataDir, box })
    await ctx.secrets.set('provider', 'old')
    const file = join(dataDir, 'secrets.json')
    const previous = readFileSync(file, 'utf8')
    const temp = file + '.tmp'
    mkdirSync(temp)
    await expect(ctx.secrets.set('provider', 'new')).rejects.toThrow()
    expect(() => ctx.secrets.delete('provider')).toThrow()
    expect(await ctx.secrets.get('provider')).toBe('old')
    expect(readFileSync(file, 'utf8')).toBe(previous)
    rmSync(temp, { recursive: true })
    await ctx.secrets.set('another', 'value')
    expect(JSON.parse(readFileSync(file, 'utf8')).provider).toBe(JSON.parse(previous).provider)
  } finally {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'win32')('opens a DPAPI credential after restarting Electron with the same isolated profile', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos Windows keychain '))
  const electron = createRequire(import.meta.url)('electron') as string
  const script = join(dataDir, 'keychain.cjs')
  const profile = join(dataDir, 'electron')
  try {
    mkdirSync(profile)
    writeFileSync(script, `
      const assert = require('node:assert/strict');
      const { readFileSync, writeFileSync } = require('node:fs');
      const { app, safeStorage } = require('electron');
      const [profile, file, action] = process.argv.slice(-3);
      app.setPath('userData', profile);
      app.whenReady().then(async () => {
        assert.ok(await safeStorage.isAsyncEncryptionAvailable());
        if (action === 'save') writeFileSync(file, await safeStorage.encryptStringAsync('beta-credential'));
        else assert.equal((await safeStorage.decryptStringAsync(readFileSync(file))).result, 'beta-credential');
        app.quit();
      }).catch(error => { console.error(error); app.exit(1); });
    `)
    const file = join(dataDir, 'credential.bin')
    const options = { windowsHide: true, timeout: 10_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } }
    execFileSync(electron, [script, profile, file, 'save'], options)
    expect(readFileSync(file).includes('beta-credential')).toBe(false)
    execFileSync(electron, [script, profile, file, 'read'], options)
  } finally { rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
}, 25_000)
