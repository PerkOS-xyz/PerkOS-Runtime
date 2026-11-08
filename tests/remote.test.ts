import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { Bots } from '../src/main/core/bots'
import { fileBox } from '../src/main/core/file-box'
import { Orgs } from '../src/main/core/orgs'
import { fromJson, nearby, RemoteAccess } from '../src/main/remote'

describe('nearby', () => {
  it('lets in this computer, private networks and Tailscale, and nothing else', () => {
    for (const address of ['127.0.0.1', '::1', '::ffff:192.168.1.20', '10.0.0.5', '172.16.0.1', '172.31.255.1', '100.64.0.1', '100.111.238.93', 'fd7a:115c:a1e0::1', 'fe80::1']) {
      expect(nearby(address), address).toBe(true)
    }
    for (const address of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1', undefined]) {
      expect(nearby(address), String(address)).toBe(false)
    }
  })
})

describe('fromJson', () => {
  it('reads null arguments as absent, as the window\'s IPC delivers them', () => {
    expect(fromJson(['kilo', null])).toEqual(['kilo', undefined])
    expect(fromJson(['a', 0, false, ''])).toEqual(['a', 0, false, ''])
    expect(fromJson(undefined)).toEqual([])
  })
})

describe('fileBox', () => {
  it('encrypts and opens a secret with a key only this account can read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perkos-box-'))
    try {
      const box = fileBox(dir)
      const sealed = await box.encrypt('gsk_example')
      expect(sealed.toString('utf8')).not.toContain('gsk_example')
      expect(await fileBox(dir).decrypt(sealed)).toBe('gsk_example')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('remote access', () => {
  let dataDir: string
  let ctx: Context
  let remote: RemoteAccess
  let port = 0
  let base = ''
  let next = 3190 + Math.floor(Math.random() * 400)

  beforeEach(async () => {
    port = next++
    base = `http://127.0.0.1:${port}`
    dataDir = mkdtempSync(join(tmpdir(), 'perkos-remote-'))
    const web = join(dataDir, 'web')
    writeFileSync(join(dataDir, 'placeholder'), '')
    ctx = new Context()
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    remote = new RemoteAccess(ctx, { dataDir, webRoot: web, port })
  })

  afterEach(async () => {
    await remote.stop()
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const pairWith = async (code: string): Promise<Response> => fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Test phone' }) })

  it('pairs a device once with the code, then serves the API over a WebSocket', async () => {
    const status = await remote.enable()
    expect(status.enabled).toBe(true)
    expect((await pairWith('123456')).status).toBe(410)

    const code = remote.pair().pairing?.code ?? ''
    expect(code).toMatch(/^\d{6}$/)
    expect((await pairWith(code === '000000' ? '111111' : '000000')).status).toBe(401)
    const paired = await pairWith(code)
    expect(paired.status).toBe(200)
    const { token } = await paired.json() as { token: string }
    expect((await pairWith(code)).status).toBe(410)
    expect((await fetch(`${base}/auth?token=${token}`)).status).toBe(204)
    expect((await fetch(`${base}/auth?token=wrong`)).status).toBe(401)

    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`)
    await new Promise(resolve => socket.once('open', resolve))
    const reply = new Promise<{ id: number; result?: unknown; error?: string }>(resolve => socket.on('message', raw => resolve(JSON.parse(String(raw)) as { id: number })))
    socket.send(JSON.stringify({ id: 1, method: 'bots.list', args: [] }))
    expect(Array.isArray((await reply).result)).toBe(true)
    expect(remote.status().devices).toMatchObject([{ name: 'Test phone', online: true }])

    const denied = new Promise<{ id: number; error?: string }>(resolve => socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id: number; error?: string }
      if (message.id === 2) resolve(message)
    }))
    socket.send(JSON.stringify({ id: 2, method: 'remote.pair', args: [] }))
    expect((await denied).error).toContain('on the computer itself')

    const closed = new Promise(resolve => socket.once('close', resolve))
    remote.revoke(remote.status().devices[0]?.id ?? '')
    await closed
    expect((await fetch(`${base}/auth?token=${token}`)).status).toBe(401)
  })

  it('stops letting codes through after five wrong ones', async () => {
    await remote.enable()
    const code = remote.pair().pairing?.code ?? ''
    const wrong = code === '999999' ? '888888' : '999999'
    for (let i = 0; i < 5; i++) await pairWith(wrong)
    expect((await pairWith(code)).status).toBe(410)
  })
})
