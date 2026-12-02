import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { signedBy, type NodeKey, type PublicJwk } from './node-key'
import { readJson, writeJson } from './store'

export const LINK_ENDED = 'x-perkos-link-ended'
export const LINK_GRANT = 'x-perkos-link-grant'
export const LINK_END_DELIVERY = 'x-perkos-link-end-delivery'
export const LINK_END_ACK = 'x-perkos-link-end-ack'
export const LINK_END_PATH = '/link/end'
export const LINK_END_MS = 30 * 24 * 60 * 60_000
const PROOF = 'perkos-link-ended+jwt'
const ACK = 'perkos-link-end-ack+jwt'

export type EndDelivery = 'told-now' | 'told-at-next-contact'
interface EndedLink { from: string; to: string; grant: string; at?: number }

export function signEnd(key: NodeKey, link: EndedLink, until = Date.now() + LINK_END_MS): string {
  return key.sign(PROOF, { ...link, until })
}

/** Bind the notice to one grant without including the token or its stored verifier. */
export const grantId = (tokenHash: string): string => createHash('sha256').update('perkos/link/end:').update(tokenHash).digest('hex')
export const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex')

interface EndNote {
  grant: string
  proof: string
  until: number
  target?: { url: string; key?: PublicJwk | undefined }
}

export class LinkEndNotes {
  constructor(private readonly file: string) {}

  active(): EndNote[] {
    const stored = readJson(this.file, []) as EndNote[]
    const active = stored.filter(note => note.until > Date.now())
    if (stored.length !== active.length) writeJson(this.file, active)
    return active
  }

  keep(key: NodeKey, link: EndedLink, target?: EndNote['target']): EndNote {
    const until = Date.now() + LINK_END_MS
    const note = { grant: link.grant, proof: signEnd(key, link, until), until, target }
    writeJson(this.file, [...this.active().filter(each => each.grant !== note.grant), note])
    return note
  }

  forget(proof: string): void {
    const notes = this.active()
    if (notes.some(note => note.proof === proof)) writeJson(this.file, notes.filter(note => note.proof !== proof))
  }
}

export function verifiesEnd(proof: unknown, key: PublicJwk | undefined, link: EndedLink): boolean {
  const claims = key === undefined ? undefined : signedBy(proof, key, PROOF)
  if (claims?.from !== link.from || claims.to !== link.to || claims.grant !== link.grant || claims.at !== link.at) return false
  const now = Date.now()
  return typeof claims.until === 'number' && claims.until > now && claims.until <= now + LINK_END_MS + 120_000
}

export function acknowledgeEnd(key: NodeKey, grant: string, proof: string): string {
  return key.sign(ACK, { grant, note: tokenHash(proof) })
}

export function verifiesEndAck(ack: unknown, note: EndNote): boolean {
  const key = note.target?.key
  const claims = key === undefined ? undefined : signedBy(ack, key, ACK)
  return claims?.grant === note.grant && claims.note === tokenHash(note.proof)
}

export function heardLinkEnd(ctx: Context, name: string, endedBy: string, delivery: EndDelivery): void {
  ctx.get('log')?.write('info', 'link.ended', { data: { endedBy, delivery } })
  ctx.emit('nodes/closed', name, 'peer-ended')
}
