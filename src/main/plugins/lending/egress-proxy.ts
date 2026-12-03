import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request, type IncomingHttpHeaders } from 'node:http'
import { BlockList, connect, isIPv4, type Socket } from 'node:net'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { systemTempRoot } from '../../core/run-temp'

const privateAddresses = new BlockList()
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) {
  privateAddresses.addSubnet(address, bits)
}

const authority = /^([a-z0-9_.-]+)(?::([0-9]{1,5}))?$/i

function forwarded(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const copy = { ...headers }
  for (const name of ['connection', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'keep-alive',
    'transfer-encoding', 'te', 'trailer', 'upgrade', ...(headers.connection ?? '').toLowerCase().split(',').map(part => part.trim())]) {
    delete copy[name]
  }
  return copy
}

export async function egressProxy(egress: string[], refused: (target: string) => void) {
  const allowed = new Set(egress.map(host => host.toLowerCase()))
  const sockets = new Set<Socket>()
  const destination = async (host: string, port: number): Promise<string | undefined> => {
    const target = host + ':' + port
    const explicit = allowed.has(target)
    if (!explicit && !([80, 443].includes(port) && allowed.has(host))) {
      refused(target)
      return
    }
    // A literal address with an explicit port can grant access to a local model.
    // Names must resolve to a public address. Use the checked address for the connection.
    const address = isIPv4(host) ? host : (await lookup(host, { family: 4 })).address
    if (privateAddresses.check(address) && !(explicit && address === host && !address.startsWith('169.254.'))) {
      refused(target)
      return
    }
    return address
  }

  const server = createServer({ maxHeaderSize: 16_384, headersTimeout: 10_000 }, async (incoming, response) => {
    const url = URL.parse(incoming.url ?? '')
    if (url?.protocol !== 'http:' || url.username || url.password || !authority.test(url.host)) {
      refused('Invalid HTTP destination')
      response.writeHead(403).end()
      return
    }
    try {
      const port = Number(url.port || 80)
      const address = await destination(url.hostname, port)
      if (response.destroyed) return
      if (address === undefined) { response.writeHead(403).end(); return }
      const upstream = request({ hostname: address, port, path: url.pathname + url.search, method: incoming.method,
        headers: { ...forwarded(incoming.headers), host: url.host }, agent: false }, result => {
        response.writeHead(result.statusCode ?? 502, forwarded(result.headers))
        result.on('error', () => response.destroy())
        result.pipe(response)
      })
      response.on('close', () => upstream.destroy())
      upstream.on('error', () => {
        if (response.headersSent) response.destroy()
        else response.writeHead(502).end()
      })
      incoming.pipe(upstream)
    } catch { // DNS failure is returned to the calling sandbox.
      response.writeHead(502).end()
    }
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('connect', async (incoming, socket, head) => {
    const target = authority.exec(incoming.url ?? '')
    const port = Number(target?.[2])
    socket.on('error', () => socket.destroy())
    if (target === null || !(port >= 1 && port <= 65535)) {
      refused('Invalid CONNECT destination')
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    socket.pause()
    try {
      const address = await destination(target[1]!.toLowerCase(), port)
      if (socket.destroyed) return
      if (address === undefined) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return }
      const upstream = connect(port, address, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        upstream.write(head)
        socket.pipe(upstream).pipe(socket)
      })
      socket.on('close', () => upstream.destroy())
      upstream.on('error', () => socket.destroy())
      upstream.on('close', () => socket.destroy())
    } catch { // DNS failure is returned to the calling sandbox.
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    }
  })
  // Log refused destinations without URL paths, headers or query strings.
  server.on('clientError', (_error, socket) => { refused('Malformed proxy request'); socket.destroy() })
  // A configured work folder may have a long path or a filesystem without Unix sockets.
  const dir = await mkdtemp(join(systemTempRoot(), 'perkos-proxy-'))
  const path = join(dir, 'socket')
  try {
    await once(server.listen(path), 'listening')
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
  return {
    open: () => connect({ path, allowHalfOpen: true }),
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    },
  }
}

// The same bounded framing runs on each side of Docker's stdin/stdout stream.
// The container can only open HTTP proxy connections. It supplies no host addresses to this layer.
function relay(input: Readable, output: Writable, open?: () => Socket, ready?: () => void) {
  const sockets = new Map<number, Socket>()
  const limit = 64 * 1024
  let pending = Buffer.alloc(0)
  let id = 0
  let stopped = false
  const stop = () => {
    stopped = true
    for (const socket of sockets.values()) socket.destroy()
    sockets.clear()
    output.end()
  }
  const send = (key: number, length: number, data?: Buffer) => {
    if (stopped) return
    if (output.writableLength > 1024 * 1024) { stop(); return }
    const header = Buffer.allocUnsafe(8)
    header.writeUInt32BE(key)
    header.writeInt32BE(length, 4)
    output.write(data === undefined ? header : Buffer.concat([header, data]))
  }
  const attach = (key: number, socket: Socket) => {
    sockets.set(key, socket)
    socket.on('data', (chunk: Buffer) => {
      for (let at = 0; at < chunk.length; at += limit) {
        const part = chunk.subarray(at, at + limit)
        send(key, part.length, part)
      }
    })
    socket.on('error', () => socket.destroy())
    socket.on('end', () => send(key, -2))
    socket.on('close', () => { if (sockets.delete(key)) send(key, -1) })
  }
  input.on('data', (chunk: Buffer) => {
    if (stopped) return
    pending = Buffer.concat([pending, chunk])
    while (pending.length >= 8) {
      const key = pending.readUInt32BE()
      const length = pending.readInt32BE(4)
      if (length < -2 || length > limit) { stop(); return }
      const end = 8 + Math.max(0, length)
      if (pending.length < end) return
      const data = pending.subarray(8, end)
      pending = pending.subarray(end)
      const socket = sockets.get(key)
      if (key === 0 && length === 0) ready?.()
      else if (length === 0 && socket === undefined && open !== undefined && sockets.size < 32) attach(key, open())
      else if (length === 0) send(key, -1)
      else if (length === -1) socket?.destroy()
      else if (length === -2) socket?.end()
      else if (socket !== undefined) {
        if (socket.writableLength > 1024 * 1024) socket.destroy()
        else socket.write(data)
      }
    }
  })
  input.on('end', stop).on('error', stop)
  output.on('error', stop)
  return {
    stop,
    ready: () => send(0, 0),
    accept: (socket: Socket) => {
      if (stopped || sockets.size >= 32) { socket.destroy(); return }
      attach(++id, socket)
      send(id, 0)
    },
  }
}

export const PROXY_PORT = 18080
export const containerRelay = `
  var __name = f => f;
  const relay = (${relay.toString()})(process.stdin, process.stdout);
  const server = require('node:net').createServer({allowHalfOpen:true}, relay.accept);
  server.listen(${PROXY_PORT}, '127.0.0.1', relay.ready);
  process.stdin.on('end', () => server.close());
`

export { relay }
