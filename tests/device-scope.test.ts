import { legacyComputer } from './link-fixture'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { VIEW_ONLY } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Orgs } from '../src/main/core/orgs'
import { RemoteAccess } from '../src/main/remote'
import { freePort } from './free-port'

describe('what a paired device may do', () => {
  let dataDir: string
  let ctx: Context
  let remote: RemoteAccess
  let base = ''

  beforeEach(async () => {
    const port = await freePort()
    base = `http://127.0.0.1:${port}`
    dataDir = mkdtempSync(join(tmpdir(), 'perkos-scope-'))
    ctx = new Context()
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
    await remote.enable()
  })

  afterEach(async () => {
    await remote.stop()
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const pair = async (body: Record<string, unknown>): Promise<string> => {
    const response = await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: remote.pair().pairing?.code, ...body }) })
    expect(response.status).toBe(200)
    return (await response.json() as { token: string }).token
  }

  /** A device's connection, opened the way its page opens it: a ticket first, then the socket. */
  const connect = async (token: string): Promise<{ socket: WebSocket; ask(method: string, ...args: unknown[]): Promise<{ result?: unknown; error?: string }> }> => {
    const ticket = await fetch(`${base}/ticket`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    const socket = new WebSocket(`${base.replace('http', 'ws')}/ws?ticket=${(await ticket.json() as { ticket: string }).ticket}`)
    await new Promise(resolve => socket.once('open', resolve))
    let last = 0
    const ask = async (method: string, ...args: unknown[]): Promise<{ result?: unknown; error?: string }> => {
      const id = ++last
      const answer = new Promise<{ result?: unknown; error?: string }>(resolve => socket.on('message', raw => {
        const message = JSON.parse(String(raw)) as { id?: number; result?: unknown; error?: string }
        if (message.id === id) resolve(message)
      }))
      socket.send(JSON.stringify({ id, method, args }))
      return answer
    }
    return { socket, ask }
  }

  it('lets a new device only look, and keeps the choice made on the computer', async () => {
    await pair({ name: 'Phone' })
    const phone = remote.status().devices[0]
    expect(phone).toMatchObject({ name: 'Phone', scope: 'view' })

    expect(remote.setScope(phone?.id ?? '', 'view').devices[0]).toMatchObject({ name: 'Phone', scope: 'view' })
    // Kept on disk: it holds after the app restarts.
    const saved = JSON.parse(readFileSync(join(dataDir, 'devices.json'), 'utf8')) as Array<{ scope?: string }>
    expect(saved[0]?.scope).toBe('view')
    expect(new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port: 1 }).status().devices[0]?.scope).toBe('view')
    expect(remote.setScope(phone?.id ?? '', 'coordinate').devices[0]?.scope).toBe('coordinate')
    expect(new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port: 1 }).status().devices[0]?.scope).toBe('coordinate')
    expect(remote.setScope(phone?.id ?? '', 'act').devices[0]?.scope).toBe('act')
  })

  it('says someone may act only while a device that may act is connected: one that may only look cannot answer an approval', async () => {
    expect(remote.someoneMayAct()).toBe(false)
    const token = await pair({ name: 'Phone' })
    const phone = remote.status().devices[0]?.id ?? ''
    remote.setScope(phone, 'act')
    // Paired and not connected: nobody is there.
    expect(remote.someoneMayAct()).toBe(false)
    const acting = await connect(token)
    expect(remote.someoneMayAct()).toBe(true)
    // Its limits change to looking only: the connection ends, and when it comes back it cannot answer.
    const ended = new Promise(resolve => acting.socket.once('close', resolve))
    remote.setScope(phone, 'view')
    await ended
    expect(remote.someoneMayAct()).toBe(false)
    const looking = await connect(token)
    expect(remote.someoneMayAct()).toBe(false)
    looking.socket.terminate()
  })

  it('ends an open connection when its limits change, and holds the new ones when the device comes back', async () => {
    const token = await pair({ name: 'Phone' })
    const phone = remote.status().devices[0]?.id ?? ''
    remote.setScope(phone, 'act')
    const first = await connect(token)
    expect((await first.ask('remote.me')).result).toEqual({ scope: 'act' })
    expect((await first.ask('orgs.create', 'Two-Table Cafe')).error).toBeUndefined()

    // The connection that could act is ended, not left to answer with what it could do before.
    const ended = new Promise(resolve => first.socket.once('close', resolve))
    remote.setScope(phone, 'view')
    await ended

    const second = await connect(token)
    expect((await second.ask('remote.me')).result).toEqual({ scope: 'view' })
    expect(Array.isArray(((await second.ask('orgs.list')).result as { orgs: unknown[] }).orgs)).toBe(true)
    expect((await second.ask('orgs.create', 'Corner Bakery')).error).toBe(VIEW_ONLY)
    expect(ctx.orgs.list().map(org => org.name)).not.toContain('Corner Bakery')

    const again = new Promise(resolve => second.socket.once('close', resolve))
    remote.setScope(phone, 'act')
    await again
    const third = await connect(token)
    expect((await third.ask('orgs.create', 'Corner Bakery')).error).toBeUndefined()
    expect(ctx.orgs.list().map(org => org.name)).toContain('Corner Bakery')
    third.socket.close()
  })

  it('does not limit a linked computer, and says so when the device is gone', async () => {
    legacyComputer(dataDir, 'Studio', 'node-studio')
    const studio = remote.status().devices[0]
    expect(studio).toMatchObject({ computer: true })
    expect(studio?.scope).toBeUndefined()
    expect(() => remote.setScope(studio?.id ?? '', 'view')).toThrow('A linked computer is not limited this way.')
    expect(() => remote.setScope('gone', 'view')).toThrow('That device is no longer paired.')
  })
  it('reconnects a coordinator with its scope and refuses approvals over the socket', async () => {
    const token = await pair({ name: 'Helper' })
    remote.setScope(remote.status().devices[0]!.id, 'coordinate')
    const connection = await connect(token)
    try {
      expect((await connection.ask('remote.me')).result).toEqual({ scope: 'coordinate' })
      expect(remote.someoneMayAct()).toBe(false)
      for (const method of ['tasks.approve', 'tasks.mergeDecision', 'plans.approve']) {
        expect((await connection.ask(method, 'task', 'request', true)).error).toBe('A coordinator cannot approve: the person approves.')
      }
      expect((await connection.ask('orgs.create', 'Cafe')).error).toBeUndefined()
    } finally {
      connection.socket.terminate()
    }
  })

})
