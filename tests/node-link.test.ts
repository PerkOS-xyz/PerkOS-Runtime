import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { NodeLink } from '../src/main/core/node-link'

interface Seen { tickets: string[]; sockets: string[] }

/**
 * The other computer, as far as a link can tell.
 * @param tickets - whether it hands out tickets, as this version does; an older one answers 405.
 * @param known - the token it knows.
 */
async function otherComputer(tickets: boolean, known: string): Promise<{ url: string; seen: Seen; close(): Promise<void> }> {
  const seen: Seen = { tickets: [], sockets: [] }
  const sockets = new WebSocketServer({ noServer: true })
  const server: Server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/ticket' || !tickets) {
      response.writeHead(405).end()
      return
    }
    seen.tickets.push(request.headers.authorization ?? '')
    if (request.headers.authorization !== `Bearer ${known}`) response.writeHead(401).end()
    else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ticket: 'one-use' }))
  })
  server.on('upgrade', (request, socket, head) => {
    seen.sockets.push(request.url ?? '')
    const params = new URL(request.url ?? '/', 'http://local').searchParams
    if (params.get('ticket') !== 'one-use' && params.get('token') !== known) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
      return
    }
    sockets.handleUpgrade(request, socket, head, client => client.send(JSON.stringify({ hello: { seq: 0, boot: 'b' } })))
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: async () => {
      for (const client of sockets.clients) client.terminate()
      await new Promise(done => server.close(done))
    },
  }
}

describe('the link to another computer', () => {
  const closing: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    for (const close of closing.splice(0)) await close()
  })

  const linkTo = async (url: string, token: string): Promise<'open' | 'unpaired'> => new Promise(resolve => {
    const link = new NodeLink(url, token, {
      state: online => {
        if (online) resolve('open')
      },
      event: () => undefined,
      reset: () => undefined,
      unpaired: () => resolve('unpaired'),
    }, { retryMinMs: 20, retryMaxMs: 60 })
    closing.push(() => link.stop())
    link.start()
  })

  it('sends its token in a header for a ticket, and opens the socket with the ticket', async () => {
    const other = await otherComputer(true, 'secret-token')
    closing.push(other.close)
    expect(await linkTo(other.url, 'secret-token')).toBe('open')
    expect(other.seen.tickets).toEqual(['Bearer secret-token'])
    expect(other.seen.sockets).toEqual(['/ws?ticket=one-use'])
  })

  it('is told it is unpaired when the other computer no longer knows its token', async () => {
    const other = await otherComputer(true, 'secret-token')
    closing.push(other.close)
    expect(await linkTo(other.url, 'an-old-token')).toBe('unpaired')
    expect(other.seen.sockets).toEqual([])
  })

  it('still links to a computer on an older version, which has no tickets', async () => {
    const other = await otherComputer(false, 'secret-token')
    closing.push(other.close)
    expect(await linkTo(other.url, 'secret-token')).toBe('open')
    expect(other.seen.sockets).toEqual(['/ws?token=secret-token'])
  })

  it('resumes from a saved position even when the last sequence was zero', async () => {
    const other = await otherComputer(true, 'secret-token')
    const dir = mkdtempSync(join(tmpdir(), 'node-position-'))
    closing.push(other.close, () => rmSync(dir, { recursive: true, force: true }))
    const positionFile = join(dir, 'position.json')
    const on = { state: vi.fn(), event: vi.fn(), reset: vi.fn(), unpaired: vi.fn() }
    const first = new NodeLink(other.url, 'secret-token', on, { positionFile })
    closing.unshift(() => first.stop())
    first.start()
    await vi.waitFor(() => expect(JSON.parse(readFileSync(positionFile, 'utf8'))).toEqual({ boot: 'b', seq: 0 }))
    first.stop()

    const second = new NodeLink(other.url, 'secret-token', on, { positionFile })
    closing.unshift(() => second.stop())
    second.start()
    await vi.waitFor(() => expect(other.seen.sockets[1]).toBe('/ws?ticket=one-use&since=0&boot=b'))
  })
})
