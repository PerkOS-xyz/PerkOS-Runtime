import type { Log } from './log'
import type { LinkTlsDetails } from './link-tls'

export const PEER_LINK_HEADER = 'x-perkos-peer-link'
export const BOARD_RESUME_HEADER = 'x-perkos-board-resume'

export type LinkEnd = 'closed' | 'stopped' | 'silence' | 'socket-error' | 'revoked' | 'session-restarted'

export interface LinkHandshake {
  version: string | null
  rttMs: number | null
  clockOffsetMs: number | null
}

/** Estimate the peer clock relative to the midpoint of the handshake. */
export function linkHandshake(version: unknown, remoteAt: unknown, startedAt: number, rttMs: number): LinkHandshake {
  return {
    version: typeof version === 'string' ? version.slice(0, 100) : null,
    rttMs,
    clockOffsetMs: typeof remoteAt === 'number' && Number.isFinite(remoteAt) ? remoteAt - (startedAt + rttMs / 2) : null,
  }
}

export class PeerLinkJournal {
  private readonly since = performance.now()
  private connected = false
  private disconnected = false
  reason?: LinkEnd

  constructor(
    private readonly log: Log | undefined,
    private readonly peerNodeId: string,
    private readonly direction: 'incoming' | 'outgoing',
    private readonly tls: LinkTlsDetails = { protocol: null, group: null },
  ) {}

  connect({ version, rttMs, clockOffsetMs }: LinkHandshake = { version: null, rttMs: null, clockOffsetMs: null }): void {
    if (this.connected) return
    this.connected = true
    this.log?.write('info', 'node.online', { data: { peerNodeId: this.peerNodeId, direction: this.direction, version, rttMs, clockOffsetMs, ...this.tls } })
  }

  disconnect(reason: LinkEnd): void {
    if (this.disconnected) return
    this.disconnected = true
    this.connect()
    this.log?.write('info', 'node.offline', {
      data: { peerNodeId: this.peerNodeId, direction: this.direction, reason: this.reason ?? reason, durationMs: performance.now() - this.since },
    })
  }
}
