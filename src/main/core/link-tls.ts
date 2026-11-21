import { X509Certificate, randomBytes } from 'node:crypto'
import { Agent, request } from 'node:https'
import { connect } from 'node:tls'
import { publicJwk, signedBy, thumbprintOf, type PublicJwk } from './node-key'

export const TLS_DISCOVERY = '/link/tls'
export const TLS_PROOF = 'perkos-link-tls+jwt'
export const WRONG_COMPUTER = 'This is not the computer you linked'

export class WrongComputer extends Error {
  constructor(readonly shown?: PublicJwk) { super(WRONG_COMPUTER) }
}

/** Release the socket to HTTP only after the handshake has proved the pinned key. */
export class PinnedLinkAgent extends Agent {
  constructor(private readonly expected: PublicJwk) { super({ maxSockets: 32 }) }

  override createConnection(options: Parameters<Agent['createConnection']>[0], callback?: Parameters<Agent['createConnection']>[1]): undefined {
    if (callback === undefined) throw new Error('Pinned TLS requires an asynchronous connection.')
    const socket = connect({ host: options.host ?? undefined, port: Number(options.port),
      servername: options.servername, minVersion: 'TLSv1.2', rejectUnauthorized: false })
    const fail = (error: Error): void => {
      clearTimeout(timeout)
      callback(error, socket)
    }
    const timeout = setTimeout(() => socket.destroy(new Error('The TLS handshake timed out.')), 15_000).unref()
    socket.once('error', fail)
    socket.once('secureConnect', () => {
      let shown: PublicJwk | undefined
      try {
        const raw = socket.getPeerCertificate().raw
        if (raw !== undefined) shown = publicJwk(new X509Certificate(raw).publicKey.export({ format: 'jwk' }))
      } catch {
        // An unreadable public key cannot match the pin.
      }
      if (shown === undefined || thumbprintOf(shown) !== thumbprintOf(this.expected)) {
        socket.destroy(new WrongComputer(shown))
        return
      }
      clearTimeout(timeout)
      socket.removeListener('error', fail)
      callback(null, socket)
    })
    return undefined
  }
}

export function validTlsPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535
}

export function tlsAddress(base: string, port: number): string {
  const address = new URL(base)
  address.protocol = 'https:'
  address.port = String(port)
  return address.origin
}

/** Discover a port without sending any credentials. Older servers answer 405. */
export async function discoverTls(base: string, expected: PublicJwk): Promise<number | undefined> {
  const nonce = randomBytes(24).toString('base64url')
  const page = new URL(TLS_DISCOVERY, base)
  page.searchParams.set('nonce', nonce)
  const answer = await fetch(page, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000) })
  if (answer.status === 405) return undefined
  if (!answer.ok) throw new Error('Could not discover the encrypted link port.')
  const body = await answer.json() as { key?: unknown; proof?: unknown }
  const shown = publicJwk(body?.key)
  const claims = shown === undefined ? undefined : signedBy(body.proof, shown, TLS_PROOF)
  if (claims?.nonce !== nonce || !validTlsPort(claims.port)) throw new Error('Could not verify the encrypted link port.')
  if (shown === undefined || thumbprintOf(shown) !== thumbprintOf(expected)) throw new WrongComputer(shown)
  return claims.port
}

/** Send a small JSON request over a pinned connection, with no redirects. */
export function pinnedPost(url: URL, agent: PinnedLinkAgent, headers: Record<string, string>, body?: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { method: 'POST', agent, headers, signal: AbortSignal.timeout(15_000) }, incoming => {
      const chunks: Buffer[] = []
      let length = 0
      incoming.on('error', reject)
      incoming.on('data', (chunk: Buffer) => {
        length += chunk.length
        if (length > 256 * 1024) {
          incoming.destroy(new Error('The encrypted link response was too large.'))
          return
        }
        chunks.push(chunk)
      })
      incoming.on('end', () => {
        const status = incoming.statusCode ?? 502
        const body = status === 204 || status === 205 || status === 304 ? null : new Uint8Array(Buffer.concat(chunks))
        resolve(new Response(body, { status }))
      })
    })
    outgoing.on('error', reject)
    outgoing.end(body)
  })
}
