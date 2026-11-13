/**
 * This computer's own key.
 *
 * A session's refresh token is a secret in a file. Whoever copies it can use
 * it from another machine until the owner next renews. A key that never
 * leaves the computer closes that: the computer makes a key pair once, keeps
 * the private half in the system keychain, and signs a small proof with it on
 * every request for tokens. The sign-in service ties the session to that key,
 * so a copied token is of no use to a machine that cannot sign with it.
 *
 * The proof is the standard one for this (DPoP, RFC 9449): a signed JWT that
 * carries the public half of the key and says which request it is for. It is
 * good for that one request, once, for about a minute.
 *
 * The key belongs to the computer, not to a session: it stays when the person
 * signs out, so the service knows the same computer when they sign in again.
 * A computer with no keychain has no key and signs in as before, tied to
 * nothing.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto'
import type { Secrets } from './secrets'

/** Where the private half is kept in the keychain. */
const KEY = 'account/node-key'

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')

/** The public half as a proof carries it: what the key is made of and nothing else. */
interface PublicJwk { kty: 'EC'; crv: 'P-256'; x: string; y: string }

/** The request a proof is for. */
export interface ProofFor {
  method: string
  /** The address asked, as the service knows itself. A query or a fragment is left out, as the standard says. */
  url: string
  /** The access token the request carries, when it carries one: the proof then names it. */
  accessToken?: string
}

/** This computer's key: what proves a request came from it. */
export class NodeKey {
  private readonly jwk: PublicJwk
  /** The key's name (RFC 7638): what the service ties a session to. */
  readonly thumbprint: string

  constructor(private readonly privateKey: KeyObject) {
    const { x, y } = createPublicKey(privateKey).export({ format: 'jwk' })
    if (typeof x !== 'string' || typeof y !== 'string') throw new Error('This is not a P-256 key.')
    this.jwk = { kty: 'EC', crv: 'P-256', x, y }
    // The members in alphabetical order with no spaces, as the thumbprint is defined.
    this.thumbprint = createHash('sha256').update(`{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`).digest('base64url')
  }

  /**
   * Sign a proof for one request. Each call makes a new one: a proof is accepted once.
   * @param request - the request it goes with.
   * @returns the value of the `DPoP` header.
   */
  proof(request: ProofFor): string {
    const address = new URL(request.url)
    const body = `${b64({ alg: 'ES256', typ: 'dpop+jwt', jwk: this.jwk })}.${b64({
      htm: request.method,
      htu: `${address.origin}${address.pathname}`,
      jti: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
      ...(request.accessToken === undefined ? {} : { ath: createHash('sha256').update(request.accessToken).digest('base64url') }),
    })}`
    return `${body}.${sign('sha256', Buffer.from(body), { key: this.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
  }
}

/**
 * This computer's key, from the keychain.
 * @param secrets - the keychain.
 * @param make - make one when there is none. Signing in does; renewing only uses the one a sign-in made.
 * @returns the key, or undefined when there is none and none was asked for, or the keychain cannot keep one.
 */
export async function nodeKey(secrets: Pick<Secrets, 'get' | 'set'>, make: boolean): Promise<NodeKey | undefined> {
  const kept = await secrets.get(KEY)
  if (kept !== undefined) {
    try {
      return new NodeKey(createPrivateKey({ key: JSON.parse(kept), format: 'jwk' }))
    } catch {
      // What is there is not a key this app made. A new one replaces it when one is asked for.
    }
  }
  if (!make) return undefined
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  try {
    await secrets.set(KEY, JSON.stringify(privateKey.export({ format: 'jwk' })))
  } catch {
    // No keychain to keep it in: a key that would be gone at the next start ties nothing.
    return undefined
  }
  return new NodeKey(privateKey)
}
