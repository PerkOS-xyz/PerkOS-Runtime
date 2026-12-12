/**
 * The `account` service: the person's PerkOS account on this computer. The
 * app works without one; signing in only says whose computer this is.
 *
 * Signing in is the desktop pattern: the app opens the system browser at the
 * sign-in page with a challenge only it can answer, the person signs in there
 * with their wallet, and the page comes back to a listener on `127.0.0.1`
 * with a one-use code. The app exchanges the code, with the answer to the
 * challenge, for its session.
 *
 * A computer with no window cannot open a browser. It asks the service for a
 * code and shows it; the person opens the sign-in page on any phone or
 * computer, signs in there, types the code and approves; this computer,
 * which has been asking every few seconds, is then given the same session.
 * Whoever sees the code, or the QR code drawn from it, can approve it with a
 * wallet of their own, and this computer would then be in their account. So
 * the session is held, not kept, until the person at this computer has read
 * the whole address of the wallet that approved and said it is theirs.
 *
 * The session's refresh token is kept in the system keychain (the `secrets`
 * service). `<dataDir>/account.json` holds only who signed in, so the app
 * opens and shows the account with no connection. The app never sees the
 * wallet's key or the sign-in page's own session.
 *
 * A refresh token is good once: renewing exchanges it for the next one, and
 * the service ends the whole session if a spent one ever comes back. So the
 * new token is kept the moment it arrives, before anything else is done with
 * the answer. Signing out tells the service, so the session ends there too
 * and not only on this computer.
 *
 * A copied refresh token should be worth nothing on another machine. So this
 * computer signs every request for tokens with a key of its own, which stays
 * in the keychain (node-key.ts), and the service ties the session to that
 * key: renewing then needs the key as well as the token. With the session
 * the service hands back a signed statement that this computer belongs to
 * the account. It is not a secret, and is kept in
 * `<dataDir>/account-device.json` for another computer of the same person to
 * read later. A computer with no keychain signs in as before, tied to nothing.
 */
import type { CloudActivationLinkInput, CloudMaterializationLinkInput, CloudStagingLinkInput } from './kernel-cloud-staging'
import { ES256, P256, LEGACY_PROOF_MAX_CHARS } from './crypto-policy'
import { archivedExportApprovalUrl, type ArchivedExportApprovalSelection } from './kernel-cloud-browser-approval'
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { AccountCode, AccountComputer, AccountStatus, AccountView, WalletChain } from '../../shared/contract'
import { PERKOS_API } from '../../shared/perkos-addresses'
import { computerName } from './computer'
import { field } from './json'
import type { CloudReviewArtifactRequest } from './kernel-cloud-review-artifact'
import { nodeKey, publicJwk, thumbprintOf, type NodeKey, type ProofFor, type PublicJwk } from './node-key'
import type {} from './nodes'
import type {} from './secrets'
import { readJson, writeJson } from './store'

/** The public client this app is to the sign-in service. It has no secret: a desktop app cannot keep one. */
export const ACCOUNT_CLIENT = 'perkos-runtime'
export const DEFAULT_ACCOUNT_ISSUER = 'https://oauth.perkos.xyz'
/** How long the browser has to come back before the sign-in is given up. */
export const SIGN_IN_WAIT_MS = 5 * 60_000
/** Where the refresh token is kept in the keychain. */
const REFRESH = 'account/refresh'
/** The grant a computer with no window collects its session with (RFC 8628). */
const CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
/** How much longer to wait between asks each time the service says this computer asks too fast. */
const SLOWER_MS = 5_000
/** How long the person at this computer has to say that the wallet that approved a code is theirs. */
export const CONFIRM_WALLET_MS = 2 * 60_000
/** The longest a page's address may be for this app to print it and draw it. */
const MOST_PAGE_LETTERS = 200
/** The longest a code is believed to last, whatever the service says. */
const LONGEST_CODE_SECONDS = 3_600
/** How long after starting the session is first renewed, and how often after that. */
const RENEW_FIRST_MS = 60_000
/**
 * How soon after sending a renewal whose answer was lost it may be sent again. For a few seconds after a refresh
 * token is exchanged the service gives another successor to whoever presents it again, for exactly this case;
 * presented later, the same token looks like a copy and ends the session. So it is sent again only while the
 * second request is sure to arrive inside that time.
 */
const RENEW_AGAIN_WITHIN_MS = 6_000
/** How often the account's computers are read while a link depends on the account: a computer taken out loses its links within this. */
const LIST_EVERY_MS = 15 * 60_000
/** How soon after starting they are read the first time. */
const LIST_FIRST_MS = 10_000
/** The least time between two readings asked for by a link that just connected. */
const LIST_GAP_MS = 60_000
const RENEW_EVERY_MS = 12 * 3_600_000

/** The wallet families a person signs in with. Only an EVM address ignores case; the others are kept as written. */
export const WALLET_CHAINS: readonly WalletChain[] = ['evm', 'solana', 'stellar']
export type { AccountCode, AccountComputer, AccountStatus, AccountView, WalletChain }
/** How long what the service says about its sign-in page is believed before it is asked again. */
const PAGE_KNOWN_MS = 5 * 60_000

/** What the sign-in service offers this computer, as its own metadata says. */
interface Offers {
  /** The page a person signs in on, opened in this computer's browser. */
  page?: string
  /** Where a computer with no window asks for a code. */
  code?: string
  /** Where a session is ended. */
  revoke?: string
  /** Where a computer asks which computers its account has. */
  devices?: string
  /** The page where the person sees their sessions and computers, opened in their browser. */
  account?: string
}

/** This computer as the account has it: its id there, and the statement the service signed for it. */
export interface AccountDevice {
  deviceId: string
  /** The signed statement that this computer belongs to the account. Absent when the service sent none this app could check. */
  certificate?: string
}

/** What a token answer holds for this app. */
interface Session {
  idToken: string
  refreshToken: string
  deviceId?: string
  certificate?: string
  access?: Access
}

/** The session's access token. It lives a few minutes, in memory only: a renewal brings the next one. */
interface Access {
  token: string
  /** True when it is tied to this computer's key, so it goes with a proof. */
  tied: boolean
  expiresAt: number
}

/** The most computers of an account this app will list. */
const MOST_COMPUTERS = 100
/** How long the service's public keys are used before they are asked for again. */
const KEYS_FRESH_MS = 10 * 60_000
/** How often the service is asked again on behalf of whoever reaches this computer over the network. */
const ASK_AGAIN_MS = 60_000

/** What this computer shows another one of the same account, to link without a code. */
export interface Linking {
  /** This computer's id in the account. */
  deviceId: string
  /** The service's signed statement that this computer belongs to the account. */
  certificate: string
  /** The key the statement names. */
  key: NodeKey
}

/** Another computer, once its statement checked out as one of this same account. */
export interface Peer {
  deviceId: string
  /** What it called itself when it signed in. Text to show. */
  name: string
  /** The node id it signed in with, when it gave one. */
  nodeId?: string
  /** The key its statement names: what its signatures are checked with. */
  jwk: PublicJwk
}

/** Why another computer's statement was not taken. The two sides say it in their own words. */
export type NotPeer = 'signed-out' | 'not-a-statement' | 'another-account' | 'taken-out'

/** How a renewal went. `ended` means the service no longer has the session, and this computer signed out. */
export type Renewal = 'renewed' | 'ended' | 'unreachable' | 'none'

export interface AccountConfig {
  dataDir: string
  /** The page the person signs in on. When absent it is the one the issuer's own metadata names, if it names one. */
  authorizeUrl?: string
  /** Who issues the session: its token endpoint and its public keys. */
  issuer?: string
  /** Opens a web page in the person's browser. Without it this computer cannot sign in. */
  openUrl?: (url: string) => void
  /** How long to wait for the browser, for tests. */
  waitMs?: number
  /** How long to wait between asks while a code waits to be approved, for tests. When absent the service says. */
  codePollMs?: number
  /** How long to wait for the person to say the wallet that approved a code is theirs, for tests. */
  confirmWalletMs?: number
  /** How often the session is renewed while the app runs. 0 never renews by itself, for tests. */
  renewEveryMs?: number
  /** How soon after a renewal whose answer was lost it is sent again, for tests. 0 never sends it again. */
  renewAgainWithinMs?: number
  /** How often the account's computers are read for the links that depend on it. 0 never reads them by itself, for tests. */
  listEveryMs?: number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    account: Account
  }
  interface Events {
    /** Someone signed in or out on this computer. */
    'account/changed'(account: AccountView | undefined): void
    /**
     * A sign-in started waiting for the person in the browser, or stopped: it finished, failed, was cancelled or
     * ran out of time. Every open view hears it, so one that did not start the sign-in still stops showing it.
     */
    'account/waiting'(waiting: boolean): void
    /**
     * The account's computers were just read: their ids there. `undefined` when they could not be read, as with
     * no connection, or when what came back was not a whole list with this computer in it. The links made by
     * the account are checked against it.
     * @param asked - when the reading was asked for: a link made or confirmed after that is not judged by it.
     */
    'account/listed'(deviceIds: readonly string[] | undefined, asked: number): void
    /** Asked before the computers are read by themselves: whoever holds a link made by the account calls `want`. */
    'account/list-wanted'(want: () => void): void
  }
}

const base64url = (data: Buffer): string => data.toString('base64url')

/** The page the browser shows when it comes back; nothing in it comes from the request. */
function page(title: string, line: string): string {
  return `<!doctype html><meta charset="utf-8"><title>PerkOS Runtime</title><body style="font-family:system-ui;background:#0e0b0a;color:#f4ede8;display:grid;place-items:center;height:100vh;margin:0"><main style="text-align:center"><h1 style="font-size:20px">${title}</h1><p style="color:#b8aca5">${line}</p></main>`
}

/** What the sign-in service answers a computer that asks for a code, as much of it as is used. */
export interface CodeAnswer {
  /** The long code only this computer has. Never shown. */
  deviceCode: string
  /** The short code the person reads off this computer. */
  userCode: string
  /** The page they open. */
  page: string
  /** The page's address with the code in it, when the service gave one that is exactly that. */
  link?: string
  /** For how many seconds the code works. */
  expiresIn: number
  /** How many seconds to wait between asks, when the service said. */
  interval?: number
}

/**
 * Read the service's answer to "give me a code", strictly: what comes of it is printed in a terminal, drawn as a
 * QR code and opened on the person's phone.
 *
 * - The code is letters, digits and dashes, 32 at most and not dashes alone: nothing that could move a terminal's
 *   cursor or pass for part of an address.
 * - The page is a web address exactly as an address parser writes it back, 200 characters at most, with no user
 *   name, no query and nothing after `#`. Whether it is a page this app trusts is the caller's to decide.
 * - How long the code lasts is an hour at most, and the wait between asks is one second to a minute.
 * - A link with the code in it is taken only when it is, letter for letter, the page, `#` and the code. Anything
 *   else is ignored: the person then types the code. This app never puts a link together itself.
 *
 * @returns the answer, or which part of it cannot be used.
 */
export function readCodeAnswer(answer: unknown): CodeAnswer | 'no-code' | 'no-page' {
  const deviceCode = field(answer, 'device_code')
  const userCode = field(answer, 'user_code')
  const expiresIn = field(answer, 'expires_in')
  if (typeof deviceCode !== 'string' || deviceCode === '' || typeof userCode !== 'string' || !/^[A-Za-z0-9-]{1,32}$/.test(userCode) || !/[A-Za-z0-9]/.test(userCode) || typeof expiresIn !== 'number' || !(expiresIn > 0)) return 'no-code'
  const page = field(answer, 'verification_uri')
  if (typeof page !== 'string' || page.length > MOST_PAGE_LETTERS) return 'no-page'
  try {
    const read = new URL(page)
    // No `?` and no `#` at all, not even with nothing after them: an address parser keeps an empty one as it came.
    if (read.href !== page || (read.protocol !== 'https:' && read.protocol !== 'http:') || read.username !== '' || read.password !== '' || page.includes('?') || page.includes('#')) return 'no-page'
  } catch { return 'no-page' }
  const interval = field(answer, 'interval')
  return {
    deviceCode,
    userCode,
    page,
    ...(field(answer, 'verification_uri_complete') === `${page}#${userCode}` ? { link: `${page}#${userCode}` } : {}),
    // A code that says it lasts for ever, or an ask every thousandth of a second, is not taken at its word.
    expiresIn: Math.min(expiresIn, LONGEST_CODE_SECONDS),
    ...(typeof interval === 'number' && Number.isFinite(interval) ? { interval: Math.min(60, Math.max(1, interval)) } : {}),
  }
}

/**
 * A computer's name as the sign-in service keeps and shows it: one line, with no control characters and without
 * the invisible characters listed here, which hide text or change the direction it reads in. The list is the
 * service's own, not every such character there is. 64 at most, as the service counts them, and never half of
 * a character. Cleaned here the same way, so that what this computer prints as its name is what the page shows
 * before the person approves.
 */
export function shownName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()
  // Cut between characters: one that is written as a pair (an emoji) is whole or not there.
  let cut = ''
  for (const character of clean) {
    if (cut.length + character.length > 64) break
    cut += character
  }
  return cut.trim()
}

/** A sentence from the service's error, when it sent a short one. */
function described(body: unknown): string | undefined {
  const text = field(body, 'error_description')
  return typeof text === 'string' && text.length > 0 && text.length <= 200 ? text : undefined
}

type CloudBrowserAction = 'start' | 'collect'
export type CloudExecutionGrantAction = 'start' | 'follow'
export type CloudExecutionGrant = { startRequestId: string; targetDigest: string; token: string; expiresAt: number }
const cloudApprovalId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const cloudStartRequestId = /^[A-Za-z0-9][A-Za-z0-9_-]{42}$/
const cloudExecutionUnavailable = () => new Error('PerkOS could not issue this Cloud execution credential.')
const maxCloudBrowserBytes = 8 * 1024
const cloudBrowserUnavailable = () => new Error('PerkOS could not confirm this Cloud reservation request.')

function cloudBrowserFields(value: unknown, fields: readonly string[]): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(name => Object.hasOwn(value, name))
}

function sendCloudBrowserRequest(url: URL, headers: Record<string, string>, body: string, signal: AbortSignal,
  maxReplyBytes = maxCloudBrowserBytes): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest(url, {
      agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.3', method: 'POST', signal,
      headers: { ...headers, 'content-type': 'application/json', accept: 'application/json', 'content-length': Buffer.byteLength(body) },
    }, response => {
      void (async () => {
        if (response.statusCode !== 200 || Number(response.headers['content-length']) > maxReplyBytes ||
          !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers['content-type'] ?? '')) {
          response.destroy()
          throw cloudBrowserUnavailable()
        }
        const chunks: Buffer[] = []
        let bytes = 0
        for await (const chunk of response as AsyncIterable<Buffer>) {
          bytes += chunk.length
          if (bytes > maxReplyBytes) throw cloudBrowserUnavailable()
          chunks.push(chunk)
        }
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes))) as unknown
      })().then(resolve, reject)
    })
    outgoing.once('error', reject)
    outgoing.end(body)
  })
}

function checkedCloudBrowserReply(action: CloudBrowserAction, reply: unknown): unknown {
  const status = field(reply, 'status')
  if (action === 'collect' && (status === 'pending' || status === 'collected') && cloudBrowserFields(reply, ['status'])) return reply
  const approved = action === 'collect'
  const handle = field(reply, 'handle')
  const expiresAt = field(reply, 'expiresAt')
  const expiry = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN
  const now = Date.now()
  if (!cloudBrowserFields(reply, approved ? ['status', 'handle', 'expiresAt'] : ['expiresAt']) ||
    (approved && (status !== 'approved' || typeof handle !== 'string' || !/^pcra_[A-Za-z0-9_-]{43}$/.test(handle))) ||
    !Number.isFinite(expiry) || new Date(expiry).toISOString() !== expiresAt || expiry <= now ||
    expiry > now + (approved ? 60_000 : 300_000)) throw cloudBrowserUnavailable()
  return reply
}

export class Account extends Service {
  static readonly inject = ['secrets']
  private readonly file: string
  /** Where this computer's place in the account is kept: its id there and its signed statement. Not a secret. */
  private readonly deviceFile: string
  private readonly issuer: string
  /** This computer's key, once it was read from the keychain. */
  private key: NodeKey | undefined
  /** The access token of the last sign-in or renewal, while it is good. Never written down. */
  private access: Access | undefined
  /** Where the service's public keys are kept, so a statement can be checked with no connection. */
  private readonly keysFile: string
  /** The service's public keys as last asked, and when. */
  private serviceKeys: { keys: unknown[]; at: number } | undefined
  /** When this computer last renewed because another computer asked to link. */
  private renewedToLink = 0
  /** What the issuer last said it offers, and when. */
  private known: { offers: Offers; at: number } | undefined
  /** The code this computer is showing while it waits to be approved. */
  private showing: AccountCode | undefined
  /** The wallet that approved the code, while the person at this computer has not yet said it is theirs. */
  private asked: AccountView | undefined
  /** Takes their answer while it is waited for. */
  private decide: ((mine: boolean) => void) | undefined
  /** Until when their answer is waited for. */
  private answerBy: number | undefined
  /**
   * True from the answer, or from a failure that leaves a session to end, until the session is kept here or
   * ended at the service: nothing is left to cancel.
   */
  private finishing = false
  /** Which way the sign-in that waits is going. */
  private how: 'browser' | 'code' | undefined
  /** A renewal that is under way: a second ask joins it, since a refresh token is good once. */
  private renewing: Promise<Renewal> | undefined
  /** Gives up the sign-in that is waiting, when the person cancels it. */
  private giveUp: AbortController | undefined
  private current: AccountView | undefined
  private waiting: Promise<AccountView> | undefined
  /** Ends a sign-in that is still waiting for the browser when the app closes. */
  private readonly closing = new AbortController()

  constructor(ctx: Context, private readonly config: AccountConfig) {
    super(ctx, 'account')
    this.file = join(config.dataDir, 'account.json')
    this.deviceFile = join(config.dataDir, 'account-device.json')
    this.keysFile = join(config.dataDir, 'account-keys.json')
    this.issuer = (config.issuer ?? DEFAULT_ACCOUNT_ISSUER).replace(/\/+$/, '')
    this.current = this.read()
    ctx.effect(() => () => this.closing.abort())
    const every = config.renewEveryMs ?? RENEW_EVERY_MS
    if (every > 0) {
      ctx.effect(() => {
        // Soon after starting, so a session that was ended elsewhere shows as signed out here; then twice a day.
        const first = setTimeout(() => void this.renew(), Math.min(RENEW_FIRST_MS, every))
        const again = setInterval(() => void this.renew(), every)
        first.unref()
        again.unref()
        return () => { clearTimeout(first); clearInterval(again) }
      })
    }
    const list = config.listEveryMs ?? LIST_EVERY_MS
    if (list > 0) {
      ctx.effect(() => {
        const first = setTimeout(() => void this.checkLinks(), Math.min(LIST_FIRST_MS, list))
        const again = setInterval(() => void this.checkLinks(), list)
        first.unref()
        again.unref()
        return () => { clearTimeout(first); clearInterval(again) }
      })
    }
  }

  /** When the computers were last read for the links. */
  private listedAt = 0

  /**
   * Read the account's computers for the links that depend on the account, and say what was read
   * (`account/listed`). A computer that was taken out of the account is not in the list any more, and its
   * links are closed by whoever holds them; with no connection they are told that it could not be read.
   * Nothing is asked where nobody is signed in or no link depends on the account.
   * @param soon - true when a link just connected: then not more than once a minute.
   */
  async checkLinks(soon = false): Promise<void> {
    if (this.current === undefined) return
    let wanted = false
    this.ctx.emit('account/list-wanted', () => { wanted = true })
    if (!wanted) return
    if (soon && Date.now() - this.listedAt < LIST_GAP_MS) return
    this.listedAt = Date.now()
    try {
      await this.computers()
      return
    } catch {
      // Asking ended this computer's own session: `account/changed` already said so.
      if (this.current === undefined) return
    }
    // A token the service no longer takes is replaced by renewing, so it is asked once more, at once: a
    // computer that was taken out learns it now and not at the next reading.
    if (this.access === undefined) {
      try {
        await this.computers()
        return
      } catch {
        if (this.current === undefined) return
      }
    }
    this.ctx.emit('account/listed', undefined, Date.now())
  }

  private read(): AccountView | undefined {
    let saved: unknown
    try { saved = readJson(this.file, undefined) } catch { return undefined }
    const wallet = field(saved, 'wallet')
    const chain = field(saved, 'chain')
    const signedInAt = field(saved, 'signedInAt')
    if (typeof wallet !== 'string' || wallet === '' || typeof signedInAt !== 'number' || !WALLET_CHAINS.includes(chain as WalletChain)) return undefined
    return { wallet, chain: chain as WalletChain, signedInAt }
  }

  /**
   * @returns this computer's place in the account, when its session is tied to its key. Read from this computer,
   *   so it answers with no connection.
   */
  device(): AccountDevice | undefined {
    if (this.current === undefined) return undefined
    let saved: unknown
    try { saved = readJson(this.deviceFile, undefined) } catch { return undefined }
    const deviceId = field(saved, 'deviceId')
    const certificate = field(saved, 'certificate')
    if (typeof deviceId !== 'string' || deviceId === '') return undefined
    return { deviceId, ...(typeof certificate === 'string' && certificate !== '' ? { certificate } : {}) }
  }

  /**
   * What this computer shows another computer of the same account so the two can link without a code: its
   * statement from the service and the key that statement names. A statement that ran out is replaced by
   * renewing, which needs a connection.
   * @param spare - true when another computer asks, not the person here: the session is then renewed for it at most once a minute.
   * @returns undefined when this computer is not signed in with a key of its own, or holds no statement that is still good.
   */
  async linking(spare = false): Promise<Linking | undefined> {
    if (this.current === undefined) return undefined
    const key = await this.proving(false)
    if (key === undefined) return undefined
    const good = (place: AccountDevice | undefined): place is AccountDevice & { certificate: string } =>
      place?.certificate !== undefined && this.expiry(place.certificate) > Date.now() + 60_000
    let place = this.device()
    if (!good(place)) {
      // Anyone who reaches this computer can ask. They do not get to spend its session over and over.
      if (spare && Date.now() - this.renewedToLink < ASK_AGAIN_MS) return undefined
      this.renewedToLink = Date.now()
      await this.renew()
      place = this.device()
    }
    return good(place) ? { deviceId: place.deviceId, certificate: place.certificate, key } : undefined
  }

  /** When a statement this computer already checked runs out, in milliseconds since 1970. 0 when it does not say. */
  private expiry(token: string): number {
    try {
      const expires = field(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')), 'exp')
      return typeof expires === 'number' ? expires * 1000 : 0
    } catch { return 0 }
  }

  /**
   * Check the statement another computer showed: is it a computer of this same account, with the key it shows?
   *
   * The statement must be the sign-in service's own, for this app, still good, about this computer's account,
   * and name the key that came with it. With a connection the account's list is asked too, so a computer that
   * was taken out is refused at once; with none, the statement stands until it runs out.
   *
   * It says who the other computer is, not that it holds the key: the caller has it sign something fresh.
   * @param certificate - the statement it showed.
   * @param key - the public key it showed with it.
   */
  async peer(certificate: unknown, key: unknown): Promise<Peer | { refused: NotPeer }> {
    const mine = this.current
    if (mine === undefined) return { refused: 'signed-out' }
    const jwk = publicJwk(key)
    if (typeof certificate !== 'string' || certificate.length > LEGACY_PROOF_MAX_CHARS || jwk === undefined) return { refused: 'not-a-statement' }
    let header: unknown
    let claims: unknown
    try { ({ header, claims } = await this.signed(certificate, true)) } catch { return { refused: 'not-a-statement' } }
    const audience = field(claims, 'aud')
    const expires = field(claims, 'exp')
    const deviceId = field(claims, 'device_id')
    const statement = field(header, 'typ') === 'device+jwt'
      && field(claims, 'typ') === 'device'
      && field(claims, 'iss') === this.issuer
      && (audience === ACCOUNT_CLIENT || (Array.isArray(audience) && audience.includes(ACCOUNT_CLIENT)))
      && typeof expires === 'number' && expires * 1000 > Date.now()
      && typeof deviceId === 'string' && deviceId !== '' && deviceId.length <= 128
      && field(field(claims, 'cnf'), 'jkt') === thumbprintOf(jwk)
    if (!statement) return { refused: 'not-a-statement' }
    // The same wallet, written the same way: only an EVM address ignores case, and the service already wrote it one way.
    if (field(claims, 'sub') !== mine.wallet || (field(claims, 'wallet_chain') ?? 'evm') !== mine.chain) return { refused: 'another-account' }
    try {
      const listed = await this.computers()
      if (!listed.some(each => each.id === deviceId)) return { refused: 'taken-out' }
    } catch {
      // Asking ended this computer's own session: it is in no account now.
      if (this.current === undefined) return { refused: 'signed-out' }
      // The list cannot be asked right now: the statement stands until it runs out.
    }
    const name = field(claims, 'node_name')
    const nodeId = field(claims, 'node_id')
    return {
      deviceId: deviceId as string,
      name: typeof name === 'string' && name.trim() !== '' ? name.trim().slice(0, 60) : 'A computer',
      ...(typeof nodeId === 'string' && /^[\w-]{1,64}$/.test(nodeId) ? { nodeId } : {}),
      jwk,
    }
  }

  /**
   * This computer's key, for signing a request for tokens.
   * @param make - make one when there is none. Sign-in can initialize a missing key; renewal only reads it.
   */
  private async proving(make: boolean): Promise<NodeKey | undefined> {
    this.key ??= await nodeKey(this.ctx.secrets, make, this.ctx.get('log'))
    return this.key
  }

  /**
   * Sign a proof that this computer holds its key, for one request to another computer: one that let this one in
   * by the account asks for it each time a connection is opened. This reads the computer's existing key.
   * @param request - the request the proof goes with.
   * @returns the value of the `DPoP` header, or undefined when this computer has no key.
   */
  async proof(request: ProofFor): Promise<string | undefined> {
    return (await this.proving(false))?.proof(request)
  }

  /** The headers of a request for tokens: with a fresh proof when this computer has a key. */
  private asking(key: NodeKey | undefined): Record<string, string> {
    return { 'content-type': 'application/json', ...(key === undefined ? {} : { dpop: key.proof({ method: 'POST', url: `${this.issuer}/oauth2/token` }) }) }
  }

  /** @returns who is signed in here, or undefined. Read from this computer, so it answers with no connection. */
  get(): AccountView | undefined {
    return this.current === undefined ? undefined : { ...this.current }
  }

  /**
   * Who is signed in, and whether this computer can sign in now. Asking never fails: with no connection the
   * answer is who signed in before, and that signing in is not possible at the moment.
   */
  async status(): Promise<AccountStatus> {
    const account = this.get()
    const offers = await this.offers()
    return {
      ...(account === undefined ? {} : { account }),
      canSignIn: this.config.openUrl !== undefined && offers.page !== undefined,
      canSignInWithCode: offers.code !== undefined,
      signingIn: this.waiting !== undefined,
      ...(offers.account === undefined ? {} : { accountPage: offers.account }),
      ...(this.showing === undefined ? {} : { code: { ...this.showing } }),
      ...(this.asked === undefined || this.answerBy === undefined ? {} : { asked: { ...this.asked }, answerBy: this.answerBy }),
      ...(this.finishing ? { finishing: true as const } : {}),
    }
  }

  /** A page reached without encryption could be anyone's. Only a service on this computer is taken that way. */
  private safe(url: unknown): url is string {
    try {
      return typeof url === 'string' && (new URL(url).protocol === 'https:' || /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(this.issuer))
    } catch { return false }
  }

  /** True when two addresses are on the same site, and the first carries no name or password in it. */
  private beside(url: string, other: string): boolean {
    const first = new URL(url)
    return first.origin === new URL(other).origin && first.username === '' && first.password === ''
  }

  /** An address this computer sends a code or a token to must be the issuer's own, whatever a document says. */
  private own(url: unknown): url is string {
    try {
      return typeof url === 'string' && new URL(url).origin === new URL(this.issuer).origin
    } catch { return false }
  }

  /**
   * What the sign-in service offers, as its own metadata says. The service lists a way in only where it really
   * answers, so the app offers to sign in only when it can be done.
   * @returns nothing offered while the service cannot be reached.
   */
  private async offers(): Promise<Offers> {
    if (this.known !== undefined && Date.now() - this.known.at < PAGE_KNOWN_MS) return this.known.offers
    const offers: Offers = {}
    try {
      const metadata: unknown = await (await fetch(`${this.issuer}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(8_000) })).json()
      const grants = field(metadata, 'grant_types_supported')
      const has = (grant: string): boolean => Array.isArray(grants) && grants.includes(grant)
      const page = field(metadata, 'authorization_endpoint')
      if (has('authorization_code') && this.safe(page)) offers.page = page
      const code = field(metadata, 'device_authorization_endpoint')
      if (has(CODE_GRANT) && this.own(code)) offers.code = code
      const revoke = field(metadata, 'revocation_endpoint')
      if (this.own(revoke)) offers.revoke = revoke
      // The session's access token is sent there: the issuer's own address or nowhere.
      const devices = field(metadata, 'devices_endpoint')
      if (this.own(devices)) offers.devices = devices
      // A page the person will sign on with their wallet: taken only on the site of the sign-in page itself, so
      // a document cannot send them to a page of someone else's.
      const account = field(metadata, 'account_page')
      if (this.safe(account) && this.safe(page) && this.beside(account, page)) offers.account = account
    } catch { /* Not reachable, or not a sign-in service: there is nothing to offer. */ }
    // A page set by hand is for a trial: it stands in for whatever the service names.
    if (this.config.authorizeUrl !== undefined) offers.page = this.config.authorizeUrl
    this.known = { offers, at: Date.now() }
    return offers
  }

  /**
   * Sign in through the system browser. One sign-in waits at a time; asking again while one waits joins it.
   * @param signal - gives up, such as when the app closes.
   * @returns who signed in.
   */
  signIn(signal?: AbortSignal): Promise<AccountView> {
    // A code that waits to be approved is another sign-in: its answer would not come through the browser.
    if (this.how === 'code') return Promise.reject(new Error('This computer is already signing in with a code. Cancel that first.'))
    return this.wait('browser', stop => this.browserSignIn(stop), signal)
  }

  /**
   * Sign in a computer that has no window: ask for a code, show it, and wait for the person to approve it on
   * the sign-in page from another device. One sign-in waits at a time.
   *
   * Approving on the page does not sign this computer in by itself: whoever saw the code can approve it with a
   * wallet of their own. The session is held until the person at this computer says the wallet is theirs
   * ({@link answerSignIn}); on no, on silence or on cancelling it is ended at the service and nothing is kept.
   *
   * @param show - shows the code and the page to type it on. Called once, as soon as the service gives them.
   * @param ask - shows the wallet that approved, whole, and asks whether it is the person's, saying until when
   *   the answer is waited for. Called once.
   * @param signal - gives up, such as when the app closes.
   * @returns who signed in.
   */
  signInWithCode(show: (code: AccountCode) => void, ask: (wallet: AccountView, answerBy: number) => void, signal?: AbortSignal): Promise<AccountView> {
    if (this.waiting !== undefined) return Promise.reject(new Error(this.how === 'code' ? 'This computer is already signing in with a code.' : 'This computer is already signing in through the browser. Cancel that first.'))
    return this.wait('code', stop => this.codeSignIn(show, ask, stop), signal)
  }

  /**
   * When the sign-in that waits has ended, however it ends; at once when none waits. For whoever is about to
   * stop the app: a session held for an answer is ended at the service on the way out, and that takes a moment.
   */
  settled(): Promise<void> {
    return this.waiting === undefined ? Promise.resolve() : this.waiting.then(() => undefined, () => undefined)
  }

  /**
   * The person at this computer says whether the wallet that approved the code is theirs.
   * @returns false when nothing was asked: there is no answer to take.
   */
  answerSignIn(mine: boolean): boolean {
    if (this.decide === undefined) return false
    this.decide(mine)
    return true
  }

  /** Run one sign-in, and say when it starts and stops waiting. Asking again while one waits joins it. */
  private wait(how: 'browser' | 'code', run: (stop: AbortSignal) => Promise<AccountView>, signal?: AbortSignal): Promise<AccountView> {
    if (this.waiting === undefined) {
      const giveUp = new AbortController()
      this.giveUp = giveUp
      this.how = how
      this.waiting = run(signal === undefined ? giveUp.signal : AbortSignal.any([signal, giveUp.signal])).finally(() => {
        this.waiting = undefined
        this.showing = undefined
        this.asked = undefined
        this.decide = undefined
        this.answerBy = undefined
        this.finishing = false
        this.how = undefined
        if (this.giveUp === giveUp) this.giveUp = undefined
        // Nobody is left to tell when the app itself is closing.
        if (!this.closing.signal.aborted) this.ctx.emit('account/waiting', false)
      })
      this.ctx.emit('account/waiting', true)
    }
    return this.waiting
  }

  /** Give up the sign-in that is waiting, in the browser or with a code, if one is. */
  cancelSignIn(): void {
    this.giveUp?.abort()
  }

  /**
   * Sign out: forget the session on this computer, and tell the service so it ends there too. This computer
   * is signed out at once, whatever the service answers; nothing else the app keeps is removed.
   * @returns true when the service confirmed the session ended, false when it could not be told. Then the
   *   session is left to lapse: its token is gone from this computer, so nothing can use it.
   */
  async signOut(): Promise<boolean> {
    // Read before it is forgotten, and forgotten before anything is awaited: this computer signs out at once.
    const reading = this.ctx.secrets.get(REFRESH)
    this.forget()
    const refresh = await reading
    if (refresh === undefined) return true
    return this.end(refresh)
  }

  /**
   * Tell the service a session is over.
   * @returns true when it confirmed, false when it could not be told. The token is then left to lapse.
   */
  private async end(refresh: string): Promise<boolean> {
    const { revoke } = await this.offers()
    if (revoke === undefined) return false
    try {
      const response = await fetch(revoke, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: refresh }),
        signal: AbortSignal.timeout(8_000),
      })
      return response.ok
    } catch {
      return false
    }
  }

  /** Forget the session here. Nothing else the app keeps is removed. */
  private forget(): void {
    this.ctx.secrets.delete(REFRESH)
    if (existsSync(this.file)) rmSync(this.file)
    // The key stays: it is the computer's, and the service knows this computer by it at the next sign-in.
    rmSync(this.deviceFile, { force: true })
    this.access = undefined
    if (this.current === undefined) return
    this.current = undefined
    this.ctx.emit('account/changed', undefined)
  }

  /**
   * Renew the session: exchange its refresh token for the next one. Asking while a renewal is under way joins
   * it, because a refresh token is good once and sending it twice would look like a copy.
   */
  renew(): Promise<Renewal> {
    // A keychain that refuses the new token leaves nothing to do now: it is tried again, and never thrown at a timer.
    this.renewing ??= this.renewOnce().catch((error: unknown): Renewal => {
      this.ctx.get('log')?.error('io.step', 'account.ts renew', error, { expected: true })
      return 'unreachable'
    }).finally(() => { this.renewing = undefined })
    return this.renewing
  }

  private async renewOnce(): Promise<Renewal> {
    const refresh = await this.ctx.secrets.get(REFRESH)
    if (refresh === undefined || this.current === undefined) return 'none'
    // A session tied to this computer's key renews only with a proof from it. One tied to nothing takes none amiss.
    const key = await this.proving(false)
    // A proof is good once, so each sending makes its own.
    const send = (): Promise<Response> => fetch(`${this.issuer}/oauth2/token`, {
      method: 'POST',
      headers: this.asking(key),
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refresh, client_id: ACCOUNT_CLIENT }),
      signal: AbortSignal.timeout(20_000),
    })
    const sent = Date.now()
    let response: Response
    try {
      response = await send()
    } catch {
      // No answer: the connection dropped. The service may have taken the token all the same, and then only a
      // second request inside its few seconds of grace gets the next one. Later, the same token would end the session.
      if (Date.now() - sent >= (this.config.renewAgainWithinMs ?? RENEW_AGAIN_WITHIN_MS)) return 'unreachable'
      try {
        response = await send()
      } catch {
        return 'unreachable'
      }
    }
    // Silent: a body that is not JSON is read as no answer, which the checks below refuse with their own message.
    const body: unknown = await response.json().catch(() => undefined)
    if (response.ok) {
      const next = field(body, 'refresh_token')
      if (typeof next !== 'string' || next === '') return 'unreachable'
      // Kept before anything else: the one just sent is spent, and losing this one would end the session.
      await this.ctx.secrets.set(REFRESH, next)
      this.hold(body)
      // A renewal brings a new statement, good for longer. A failure here leaves the one from before.
      await this.place(body, this.current, key).catch((error: unknown) => { this.ctx.get('log')?.error('io.step', 'account.ts renew place', error, { expected: true }) })
      return 'renewed'
    }
    // The service no longer has this session: it was ended, it ran out, or its token was used somewhere else.
    if (response.status === 400 && field(body, 'error') === 'invalid_grant') {
      this.ctx.get('log')?.write('warn', 'account.session_ended', { msg: 'PerkOS no longer has this computer\'s session, so it signed out here' })
      this.forget()
      return 'ended'
    }
    // The session is tied to a key this computer no longer has (a keychain that was reset, a data folder that
    // was copied): nothing here can ever renew it. Signing in again makes a new key and a new session.
    if (response.status === 400 && field(body, 'error') === 'invalid_dpop_proof' && key === undefined) {
      this.ctx.get('log')?.write('warn', 'account.key_lost', { msg: 'This computer\'s session is tied to a key it no longer has, so it signed out here' })
      this.forget()
      return 'ended'
    }
    // Anything else is the service having trouble, or this computer's clock being off. The session is kept and tried again later.
    return 'unreachable'
  }

  private async browserSignIn(signal?: AbortSignal): Promise<AccountView> {
    const open = this.config.openUrl
    if (open === undefined) throw new Error('This computer cannot open a browser to sign in.')
    const { page } = await this.offers()
    if (page === undefined) throw new Error('Signing in to PerkOS is not available right now. Try again later.')
    // The challenge: the page only ever sees the digest, and the code it hands back is useless without the verifier.
    const verifier = base64url(randomBytes(32))
    const challenge = base64url(createHash('sha256').update(verifier).digest())
    const state = base64url(randomBytes(16))
    const back = await this.listen(state, signal)
    try {
      const url = new URL(page)
      for (const [name, value] of Object.entries({ response_type: 'code', client_id: ACCOUNT_CLIENT, redirect_uri: back.redirect, code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'openid' })) url.searchParams.set(name, value)
      open(url.toString())
      const code = await back.code
      // The session is tied to this computer's key from the start.
      const key = await this.proving(true)
      return await this.keep(await this.exchange(code, verifier, back.redirect, key), key)
    } finally {
      back.close()
    }
  }

  /** Check who the session is for, and keep it: the refresh token in the keychain, who signed in beside it. */
  private async keep(tokens: Session, key: NodeKey | undefined, known?: AccountView): Promise<AccountView> {
    // Checked once: an identity that was shown to the person and vouched for is the one kept.
    const account = known ?? await this.identity(tokens.idToken)
    await this.ctx.secrets.set(REFRESH, tokens.refreshToken)
    writeJson(this.file, account)
    this.access = tokens.access
    // The session is kept either way: what the service says about this computer is extra.
    await this.place({ device_id: tokens.deviceId, device_certificate: tokens.certificate }, account, key).catch((error: unknown) => { this.ctx.get('log')?.error('io.step', 'account.ts sign-in place', error, { expected: true }) })
    this.current = account
    this.ctx.emit('account/changed', { ...account })
    return { ...account }
  }

  /**
   * Keep this computer's place in the account as a token answer gives it: its id there, and the statement the
   * service signed for it. The statement is kept only when it checks out: signed by the service, for this app,
   * about this account and this computer's own key. A session tied to nothing has no place, and none is kept.
   */
  private async place(answer: unknown, account: AccountView, key: NodeKey | undefined): Promise<void> {
    const deviceId = field(answer, 'device_id')
    if (key === undefined || typeof deviceId !== 'string' || deviceId === '' || deviceId.length > 128) {
      rmSync(this.deviceFile, { force: true })
      return
    }
    const certificate = field(answer, 'device_certificate')
    const good = typeof certificate === 'string' && certificate.length <= LEGACY_PROOF_MAX_CHARS && await this.certified(certificate, account, key, deviceId)
    writeJson(this.deviceFile, { deviceId, ...(good ? { certificate } : {}) })
  }

  /** Whether a statement is the service's own, for this app, and says this computer, with its key, is in this account. */
  private async certified(token: string, account: AccountView, key: NodeKey, deviceId: string): Promise<boolean> {
    let header: unknown
    let claims: unknown
    try { ({ header, claims } = await this.signed(token)) } catch { return false }
    const audience = field(claims, 'aud')
    const expires = field(claims, 'exp')
    return field(header, 'typ') === 'device+jwt'
      && field(claims, 'typ') === 'device'
      && field(claims, 'iss') === this.issuer
      && (audience === ACCOUNT_CLIENT || (Array.isArray(audience) && audience.includes(ACCOUNT_CLIENT)))
      && field(claims, 'sub') === account.wallet
      && field(claims, 'device_id') === deviceId
      && field(field(claims, 'cnf'), 'jkt') === key.thumbprint
      && typeof expires === 'number' && expires * 1000 > Date.now()
  }

  /** The session in a token answer, or an error when it holds none. */
  private session(body: unknown): Session {
    const idToken = field(body, 'id_token')
    const refreshToken = field(body, 'refresh_token')
    if (typeof idToken !== 'string' || typeof refreshToken !== 'string' || refreshToken === '') throw new Error('PerkOS answered the sign-in without a session. Try again.')
    const deviceId = field(body, 'device_id')
    const certificate = field(body, 'device_certificate')
    const access = this.accessIn(body)
    return { idToken, refreshToken, ...(typeof deviceId === 'string' ? { deviceId } : {}), ...(typeof certificate === 'string' ? { certificate } : {}), ...(access === undefined ? {} : { access }) }
  }

  /** The access token in a token answer, with how long it is good and whether it is tied to this computer's key. */
  private accessIn(body: unknown): Access | undefined {
    const token = field(body, 'access_token')
    const expiresIn = field(body, 'expires_in')
    if (typeof token !== 'string' || token === '' || typeof expiresIn !== 'number' || !(expiresIn > 0)) return undefined
    return { token, tied: field(body, 'token_type') === 'DPoP', expiresAt: Date.now() + expiresIn * 1000 }
  }

  /** Keep the access token a renewal brought, in memory. */
  private hold(body: unknown): void {
    this.access = this.accessIn(body)
  }

  /** Bind a locally invited coordinator to the account that invited it. */
  supportAccount(): string | undefined {
    const account = this.current
    if (account === undefined) return undefined
    const wallet = account.chain === 'evm' ? account.wallet.toLowerCase() : account.wallet
    return createHash('sha256').update(account.chain + ':' + wallet).digest('hex')
  }

  /** A fresh proof for Support's live session check. The headers stay inside the Runtime core. */
  async supportHeaders(method: 'GET' | 'POST', account: string): Promise<Record<string, string>> {
    const denied = new Error('Sign in to your PerkOS account in Runtime to use Support.')
    if (this.supportAccount() !== account) throw denied
    if (this.access === undefined || this.access.expiresAt - Date.now() < 30_000) {
      const renewal = await this.renew()
      if (renewal === 'unreachable') throw new Error('PerkOS Support is unavailable. Could not renew your session. Try again shortly.')
    }
    const access = this.access
    if (access === undefined || access.expiresAt <= Date.now()) throw denied
    const key = access.tied ? await this.proving(false) : undefined
    if (this.supportAccount() !== account || (access.tied && key === undefined)) throw denied
    // Check that a renewal racing a different sign-in did not leave that account's token in memory.
    let claims: unknown
    try { claims = JSON.parse(Buffer.from(access.token.split('.')[1] ?? '', 'base64url').toString('utf8')) } catch { throw denied }
    const chain = field(claims, 'wallet_chain') ?? 'evm'
    const subject = field(claims, 'sub')
    if (typeof subject !== 'string' || typeof chain !== 'string') throw denied
    const wallet = chain === 'evm' ? subject.toLowerCase() : subject
    if (createHash('sha256').update(chain + ':' + wallet).digest('hex') !== account) throw denied
    const url = `${this.issuer}/oauth2/runtime-support/session`
    return key === undefined ? { authorization: `Bearer ${access.token}` }
      : { authorization: `DPoP ${access.token}`, dpop: key.proof({ method, url, accessToken: access.token }) }
  }

  /** Cloud approval shares the pinned production or explicitly configured trial sign-in host. */
  cloudBrowserOrigin(): string {
    if (this.issuer === DEFAULT_ACCOUNT_ISSUER) return 'https://auth.perkos.xyz'
    const issuer = URL.parse(this.issuer)
    const page = URL.parse(this.config.authorizeUrl ?? this.issuer)
    if (issuer?.protocol !== 'https:' || issuer.origin !== this.issuer ||
      page?.protocol !== 'https:' || page.username || page.password) throw cloudBrowserUnavailable()
    return page.origin
  }

  /** Start or collect an approval with this desktop's live DPoP session. Credentials remain in the main process. */
  async cloudBrowserReservation(action: CloudBrowserAction, expectedWallet: string, body: object, signal: AbortSignal): Promise<unknown> {
    signal = AbortSignal.any([signal, this.closing.signal])
    signal.throwIfAborted()
    const denied = new Error('Sign in to the matching PerkOS wallet on this Runtime computer to approve a Cloud reservation.')
    const mine = this.current
    const accountId = expectedWallet.toLowerCase()
    const deviceId = this.device()?.deviceId
    if (mine?.chain !== 'evm' || !/^0x[a-f0-9]{40}$/.test(accountId) || mine.wallet.toLowerCase() !== accountId || !deviceId) throw denied
    const issuer = URL.parse(this.issuer)
    if (issuer?.protocol !== 'https:' || issuer.origin !== this.issuer || (action !== 'start' && action !== 'collect')) throw cloudBrowserUnavailable()
    const url = new URL(`/oauth2/runtime-transfer/approval/${action}`, issuer)
    const start = action === 'start'
    const invalid = new Error('The Cloud reservation approval request is invalid.')
    let encoded: string
    let value: unknown
    try {
      encoded = JSON.stringify(body)
      if (Buffer.byteLength(encoded) > maxCloudBrowserBytes) throw invalid
      value = JSON.parse(encoded)
    } catch { throw invalid }
    const collector = field(value, 'collectorSecret')
    const code = field(value, 'code')
    const subject = field(value, 'subject')
    const epoch = field(subject, 'deviceEpoch')
    if (!cloudBrowserFields(value, start ? ['subject', 'code', 'collectorSecret'] : ['collectorSecret']) ||
      typeof collector !== 'string' || !/^crs_[A-Za-z0-9_-]{43}$/.test(collector) ||
      (start && (typeof code !== 'string' || !/^crb_[A-Za-z0-9_-]{43}$/.test(code) || code.slice(4) === collector.slice(4) ||
        field(subject, 'accountId') !== accountId || field(subject, 'deviceId') !== deviceId || typeof epoch !== 'number' ||
        !Number.isSafeInteger(epoch) || epoch < 1))) throw invalid

    const sameAccount = () => this.current === mine && this.device()?.deviceId === deviceId
    const headers = await this.cloudRequestProof(url, accountId, sameAccount, denied, signal)
    signal.throwIfAborted()
    if (!sameAccount()) throw denied
    // Silent: TLS and decoding errors can contain private request details. Keep only a safe error or the cancellation.
    const reply = await sendCloudBrowserRequest(url, headers, encoded, AbortSignal.any([signal, AbortSignal.timeout(8_000)])).catch(() => {
      signal.throwIfAborted()
      throw cloudBrowserUnavailable()
    })
    signal.throwIfAborted()
    if (!sameAccount()) throw denied
    return checkedCloudBrowserReply(action, reply)
  }

  async cloudArchivedExportApproval(selection: ArchivedExportApprovalSelection, expectedWallet: string, signal: AbortSignal): Promise<string> {
    signal = AbortSignal.any([signal, this.closing.signal])
    signal.throwIfAborted()
    const denied = new Error('Sign in to the matching PerkOS wallet to approve this archived export.')
    const mine = this.current
    const deviceId = this.device()?.deviceId
    const accountId = expectedWallet.toLowerCase()
    if (mine?.chain !== 'evm' || !/^0x[a-f0-9]{40}$/.test(accountId) || mine.wallet.toLowerCase() !== accountId || !deviceId) throw denied
    const { bindingId, intentKey, sourceReceiptId, taskId, taskRevision } = selection
    if (![bindingId, intentKey, sourceReceiptId, taskId].every(id => typeof id === 'string' && cloudApprovalId.test(id)) ||
      !Number.isSafeInteger(taskRevision) || taskRevision <= 0) throw new Error('The archived export selection is invalid.')
    const unavailable = () => new Error('PerkOS could not open approval for this archived export.')
    const issuer = URL.parse(this.issuer)
    if (issuer?.protocol !== 'https:' || issuer.origin !== this.issuer) throw unavailable()
    const browserOrigin = this.cloudBrowserOrigin()
    const source = new URL('/oauth2/runtime-transfer/archive/export/start', issuer)
    const code = 'exb_' + randomBytes(32).toString('base64url')
    const current = () => this.current === mine && this.device()?.deviceId === deviceId
    const headers = await this.cloudRequestProof(source, accountId, current, denied, signal)
    signal.throwIfAborted()
    if (!current()) throw denied
    const body = { bindingId, intentKey, sourceReceiptId, taskId, taskRevision, code }
    const reply = await sendCloudBrowserRequest(source, headers, JSON.stringify(body), AbortSignal.any([signal, AbortSignal.timeout(8_000)]))
      .catch(() => { signal.throwIfAborted(); throw unavailable() })
    signal.throwIfAborted()
    if (!current()) throw denied
    return archivedExportApprovalUrl(reply, browserOrigin, code)
  }

  /** Obtain an exact Cloud execution grant using a fresh proof from this desktop's account. */
  async cloudExecutionGrant(action: CloudExecutionGrantAction, expectedWallet: string,
    selection: { bindingId: string; approvalId: string; targetDigest: string }, signal: AbortSignal): Promise<CloudExecutionGrant> {
    signal = AbortSignal.any([signal, this.closing.signal])
    signal.throwIfAborted()
    const denied = new Error('Sign in to the matching PerkOS wallet on this Runtime computer to use the Cloud task.')
    const mine = this.current
    const accountId = expectedWallet.toLowerCase()
    const deviceId = this.device()?.deviceId
    if (mine?.chain !== 'evm' || mine.wallet.toLowerCase() !== accountId || !/^0x[a-f0-9]{40}$/.test(accountId) || !deviceId) throw denied
    const { bindingId, approvalId, targetDigest } = selection
    if ((action !== 'start' && action !== 'follow') || typeof bindingId !== 'string' || !cloudApprovalId.test(bindingId) ||
      typeof approvalId !== 'string' || !cloudApprovalId.test(approvalId) ||
      typeof targetDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(targetDigest)) throw cloudExecutionUnavailable()

    const url = new URL('/kernel-execution/v1alpha1/grants/' + action, PERKOS_API)
    const sameAccount = () => this.current === mine && this.device()?.deviceId === deviceId
    const headers = await this.cloudRequestProof(url, accountId, sameAccount, denied, signal)
    signal.throwIfAborted()
    if (!sameAccount()) throw denied
    // Silent: Keep remote errors and malformed responses outside the account UI and log.
    const reply = await sendCloudBrowserRequest(url, headers, JSON.stringify({ bindingId, approvalId, targetDigest }),
      AbortSignal.any([signal, AbortSignal.timeout(8_000)])).catch(() => {
      signal.throwIfAborted()
      throw cloudExecutionUnavailable()
    })
    signal.throwIfAborted()
    if (!sameAccount()) throw denied

    const startRequestId = field(reply, 'startRequestId')
    const token = field(reply, 'token')
    const expiresAt = field(reply, 'expiresAt')
    const expected = action === 'start' ? /^pks_start_[A-Za-z0-9_-]{43}$/ : /^pks_follow_[A-Za-z0-9_-]{43}$/
    if (!cloudBrowserFields(reply, ['startRequestId', 'targetDigest', 'token', 'expiresAt']) ||
      field(reply, 'targetDigest') !== targetDigest ||
      typeof startRequestId !== 'string' || !cloudStartRequestId.test(startRequestId) ||
      typeof token !== 'string' || !expected.test(token) || typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw cloudExecutionUnavailable()
    return { startRequestId, targetDigest, token, expiresAt }
  }

  /** Read one server-authorized plan with the live desktop account and key. */
  async cloudReviewArtifact(expectedWallet: string, body: CloudReviewArtifactRequest, cancel: AbortSignal): Promise<unknown> {
    const signal = AbortSignal.any([cancel, this.closing.signal, AbortSignal.timeout(8_000)])
    signal.throwIfAborted()
    const mine = this.current
    const accountId = expectedWallet.toLowerCase()
    const deviceId = this.device()?.deviceId
    if (mine?.chain !== 'evm' || mine.wallet.toLowerCase() !== accountId || !deviceId) return
    const url = new URL('/kernel-reviews/v1alpha1/runtime/artifact', PERKOS_API)
    const sameAccount = () => this.current === mine && this.device()?.deviceId === deviceId
    const denied = new Error('The Cloud Review plan is unavailable.')
    try {
      const headers = await this.cloudRequestProof(url, accountId, sameAccount, denied, signal)
      signal.throwIfAborted()
      if (!sameAccount()) return
      const reply = await sendCloudBrowserRequest(url, headers, JSON.stringify(body), signal, 2 * 1024 * 1024)
      if (!signal.aborted && sameAccount()) return reply
    } catch { /* Remote failures cannot expose account credentials or artifact data. */ }
  }

  /** Request a link using the live device proof for the separate staging decision. */
  cloudStagingLink(expectedWallet: string, body: CloudStagingLinkInput, caller: AbortSignal): Promise<unknown> {
    return this.cloudDestinationLink('staging', expectedWallet, body, caller)
  }

  cloudMaterializationLink(expectedWallet: string, body: CloudMaterializationLinkInput, caller: AbortSignal): Promise<unknown> {
    return this.cloudDestinationLink('materialization', expectedWallet, body, caller)
  }

  cloudActivationLink(expectedWallet: string, body: CloudActivationLinkInput, caller: AbortSignal): Promise<unknown> {
    return this.cloudDestinationLink('activation', expectedWallet, body, caller)
  }

  private async cloudDestinationLink(purpose: 'staging' | 'materialization' | 'activation', expectedWallet: string,
    body: CloudStagingLinkInput | CloudMaterializationLinkInput | CloudActivationLinkInput, caller: AbortSignal): Promise<unknown> {
    const signal = AbortSignal.any([caller, this.closing.signal, AbortSignal.timeout(8_000)])
    signal.throwIfAborted()
    const mine = this.current
    const accountId = expectedWallet.toLowerCase()
    const deviceId = this.device()?.deviceId
    const denied = new Error(`Sign in to the matching PerkOS wallet in Runtime to approve Cloud ${purpose}.`)
    if (mine?.chain !== 'evm' || mine.wallet.toLowerCase() !== accountId || !deviceId) throw denied
    const issuer = URL.parse(this.issuer)
    const unavailable = () => new Error(`PerkOS could not open the destination ${purpose} approval.`)
    if (issuer?.protocol !== 'https:' || issuer.origin !== this.issuer) throw unavailable()
    const url = new URL(`/oauth2/runtime-transfer/destination/${purpose}/start`, issuer)
    const sameAccount = () => this.current === mine && this.device()?.deviceId === deviceId
    const headers = await this.cloudRequestProof(url, accountId, sameAccount, denied, signal)
    signal.throwIfAborted()
    if (!sameAccount()) throw denied
    // Silent: Return a generic approval error without forwarding issuer replies or credentials.
    const reply = await sendCloudBrowserRequest(url, headers, JSON.stringify(body), signal).catch(() => {
      signal.throwIfAborted()
      throw unavailable()
    })
    signal.throwIfAborted()
    if (!sameAccount()) throw denied
    return reply
  }

  private async cloudRequestProof(url: URL, accountId: string, sameAccount: () => boolean, denied: Error,
    signal: AbortSignal): Promise<Record<string, string>> {
    if (this.access === undefined || this.access.expiresAt - Date.now() < 30_000) await this.renew()
    signal.throwIfAborted()
    const access = this.access
    const key = await this.proving(false)
    if (!access?.tied || !key || access.token.length > 8_192 - 'DPoP '.length ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(access.token)) throw denied
    let claims: unknown
    try { ({ claims } = await this.signed(access.token)) } catch { throw denied }
    const expiry = field(claims, 'exp')
    const session = field(claims, 'sid')
    const subjectWallet = field(claims, 'sub')
    // The token names the account session and key. OAuth checks the current device epoch from its registry.
    if (!sameAccount() || access.expiresAt <= Date.now() || typeof expiry !== 'number' || !Number.isSafeInteger(expiry) ||
      expiry * 1000 <= Date.now() || field(claims, 'iss') !== this.issuer || field(claims, 'aud') !== this.issuer ||
      field(claims, 'typ') !== 'account' || field(claims, 'client_id') !== ACCOUNT_CLIENT || field(claims, 'wallet_chain') !== 'evm' ||
      typeof subjectWallet !== 'string' || subjectWallet.toLowerCase() !== accountId || typeof session !== 'string' || !session ||
      field(field(claims, 'cnf'), 'jkt') !== key.thumbprint) throw denied
    signal.throwIfAborted()
    return { authorization: `DPoP ${access.token}`, dpop: key.proof({ method: 'POST', url: url.href, accessToken: access.token }) }
  }

  /**
   * The computers of the account this computer is signed in to, as the sign-in service lists them: the one seen
   * last first, and which one is this. Read only: taking a computer out is done by the person, on the account page.
   * @throws with a sentence the person can act on when nobody is signed in or the service cannot be asked.
   */
  async computers(): Promise<AccountComputer[]> {
    if (this.current === undefined) throw new Error('Nobody is signed in to PerkOS on this computer.')
    const { devices } = await this.offers()
    if (devices === undefined) throw new Error('The list of computers is not available right now. Try again later.')
    const unreachable = new Error('Cannot reach PerkOS to read the computers of this account. Check the connection and try again.')
    // The access token is good for a few minutes. One that ran out is replaced by renewing, as the app does anyway.
    if (this.access === undefined || this.access.expiresAt - Date.now() < 30_000) {
      if (await this.renew() === 'ended') throw new Error('This computer is no longer signed in to PerkOS.')
    }
    const access = this.access
    if (access === undefined || access.expiresAt <= Date.now()) throw unreachable
    // A session tied to this computer's key shows the key with the token, for this request and this token.
    const key = access.tied ? await this.proving(false) : undefined
    if (access.tied && key === undefined) throw unreachable
    const asked = Date.now()
    let response: Response
    try {
      response = await fetch(devices, {
        headers: key === undefined
          ? { authorization: `Bearer ${access.token}` }
          : { authorization: `DPoP ${access.token}`, dpop: key.proof({ method: 'GET', url: devices, accessToken: access.token }) },
        signal: AbortSignal.timeout(20_000),
      })
    } catch {
      throw unreachable
    }
    if (response.status === 401) {
      // The token is no longer taken (the session ended, or this computer was taken out): the next ask starts by renewing.
      this.access = undefined
      throw new Error('PerkOS did not take this computer\'s session for the list. Try again in a moment.')
    }
    // Silent: a body that is not JSON is read as no answer, which the checks below refuse with their own message.
    const body: unknown = await response.json().catch(() => undefined)
    const listed = field(body, 'devices')
    if (!response.ok || !Array.isArray(listed)) throw unreachable
    const when = (value: unknown): number | undefined => {
      const at = typeof value === 'string' ? Date.parse(value) : Number.NaN
      return Number.isFinite(at) ? at : undefined
    }
    // Every computer the service listed, also one whose entry this app cannot show: a link is checked by the id
    // alone. Links are closed on what this says, so it is taken only when it can be a true list: every entry
    // names a computer, and this computer is among them, as it always is where the service takes its token. An
    // empty list, or one in a shape this app does not know, closes nothing.
    const ids = listed.map(each => field(each, 'device_id'))
    const own = this.device()?.deviceId
    const whole = own !== undefined && ids.every((id): id is string => typeof id === 'string' && id !== '') && ids.includes(own)
    if (whole) this.listedAt = Date.now()
    this.ctx.emit('account/listed', whole ? ids as string[] : undefined, asked)
    const computers: AccountComputer[] = []
    for (const each of listed.slice(0, MOST_COMPUTERS)) {
      const id = field(each, 'device_id')
      const name = field(each, 'name')
      const firstSeenAt = when(field(each, 'first_seen_at'))
      // An entry this app cannot read is left out, not guessed at.
      if (typeof id !== 'string' || id === '' || typeof name !== 'string' || name === '' || firstSeenAt === undefined) continue
      const lastSeenAt = when(field(each, 'last_seen_at'))
      computers.push({ id: id.slice(0, 128), name: name.slice(0, 64), firstSeenAt, ...(lastSeenAt === undefined ? {} : { lastSeenAt }), current: field(each, 'current') === true })
    }
    return computers
  }

  /** Wait, unless the person gives up or the app closes first. */
  private pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', stopped)
        this.closing.signal.removeEventListener('abort', stopped)
      }
      const stopped = (): void => { done(); reject(new Error('The sign-in was cancelled.')) }
      const timer = setTimeout(() => { done(); resolve() }, ms)
      signal.addEventListener('abort', stopped, { once: true })
      this.closing.signal.addEventListener('abort', stopped, { once: true })
      if (signal.aborted || this.closing.signal.aborted) stopped()
    })
  }

  /**
   * Hold a session a code brought until the person at this computer says the wallet that approved is theirs.
   * @returns how it ended: they said yes, they said no, nobody answered in time, or the sign-in was given up.
   * @throws what `ask` threw, with nothing left waiting.
   */
  private confirmWallet(account: AccountView, ask: (wallet: AccountView, answerBy: number) => void, signal: AbortSignal): Promise<'yes' | 'no' | 'silent' | 'cancelled'> {
    return new Promise((resolve, reject) => {
      /** Stop waiting, on every way out: a wait left running would later take down another sign-in's question. */
      const over = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', stopped)
        this.closing.signal.removeEventListener('abort', stopped)
        this.asked = undefined
        this.decide = undefined
        this.answerBy = undefined
      }
      const done = (how: 'yes' | 'no' | 'silent' | 'cancelled'): void => { over(); resolve(how) }
      const stopped = (): void => done('cancelled')
      const wait = this.config.confirmWalletMs ?? CONFIRM_WALLET_MS
      const timer = setTimeout(() => done('silent'), wait)
      signal.addEventListener('abort', stopped, { once: true })
      this.closing.signal.addEventListener('abort', stopped, { once: true })
      if (signal.aborted || this.closing.signal.aborted) return stopped()
      // The code did its work: what waits now is the answer.
      this.showing = undefined
      this.asked = { ...account }
      this.decide = answer => done(answer ? 'yes' : 'no')
      this.answerBy = Date.now() + wait
      try {
        this.ctx.emit('account/waiting', true)
        ask({ ...account }, this.answerBy)
      } catch (problem) {
        over()
        reject(problem instanceof Error ? problem : new Error(String(problem)))
      }
    })
  }

  /**
   * Ask for a code, show it, and ask for the session until the person approves, refuses or runs out of time.
   * Then hold the session until the person here says the wallet that approved is theirs.
   */
  private async codeSignIn(show: (code: AccountCode) => void, ask: (wallet: AccountView, answerBy: number) => void, signal: AbortSignal): Promise<AccountView> {
    const offers = await this.offers()
    if (offers.code === undefined) throw new Error('Signing in with a code is not available right now. Try again later.')
    // The name the person is shown before they approve, so they can tell this computer from another.
    const node = this.ctx.get('nodes')?.self()
    // Cleaned as the service will, so the name printed here is the name the page shows.
    const computer = shownName(node?.name ?? computerName()) || 'A computer'
    let response: Response
    try {
      response = await fetch(offers.code, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: ACCOUNT_CLIENT, scope: 'openid', node_name: computer, ...(node === undefined ? {} : { node_id: node.id }) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      })
    } catch {
      if (signal.aborted) throw new Error('The sign-in was cancelled.')
      throw new Error('Cannot reach PerkOS to start signing in. Check the connection and try again.')
    }
    // Silent: a body that is not JSON is read as no answer, which the checks below refuse with their own message.
    const asked: unknown = await response.json().catch(() => undefined)
    if (!response.ok) throw new Error(described(asked) ?? 'PerkOS could not start the sign-in. Try again.')
    const read = readCodeAnswer(asked)
    if (read === 'no-code') throw new Error('PerkOS answered without a code to show. Try again.')
    // The person is sent to this address with a code that signs this computer in: it must be the sign-in page's
    // own site, reached with encryption, and nothing but a plain address.
    // The site of the sign-in page the service lists, or the service's own where it lists none.
    if (read === 'no-page' || !this.safe(read.page) || new URL(read.page).origin !== new URL(offers.page ?? this.issuer).origin) {
      throw new Error('PerkOS answered with a page this app does not trust. Nobody was signed in.')
    }
    const { deviceCode, interval } = read
    const code: AccountCode = { userCode: read.userCode, page: read.page, ...(read.link === undefined ? {} : { link: read.link }), computer, expiresAt: Date.now() + read.expiresIn * 1000 }
    this.showing = code
    this.ctx.emit('account/waiting', true)
    show({ ...code })

    // The session is tied to this computer's key from the start: every ask carries a new proof from it.
    const key = await this.proving(true)
    let gap = this.config.codePollMs ?? Math.max(1, interval ?? 5) * 1000
    while (Date.now() < code.expiresAt) {
      await this.pause(gap, signal)
      let answer: Response
      try {
        answer = await fetch(`${this.issuer}/oauth2/token`, {
          method: 'POST',
          headers: this.asking(key),
          body: JSON.stringify({ grant_type: CODE_GRANT, device_code: deviceCode, client_id: ACCOUNT_CLIENT }),
          signal: AbortSignal.timeout(20_000),
        })
      } catch {
        // A connection that drops for a moment does not lose the code: it is asked again until the code runs out.
        continue
      }
      // Silent: a body that is not JSON is read as no answer, which the checks below refuse with their own message.
      const said: unknown = await answer.json().catch(() => undefined)
      if (answer.ok) {
        // Read before anything can fail: an answer with a refresh token and no identity is a session all the same.
        const refresh = field(said, 'refresh_token')
        const held = typeof refresh === 'string' && refresh !== '' ? refresh : undefined
        // With one, there is a session at the service from here. Whatever happens next, it is kept here or ended there.
        let open = held !== undefined
        let keeping = false
        try {
          const tokens = this.session(said)
          // Someone approved. Whether it was the person at this computer is theirs to say, with the whole address
          // in front of them: nothing is kept before that.
          const account = await this.identity(tokens.idToken)
          const answered = await this.confirmWallet(account, ask, signal)
          this.finishing = true
          this.ctx.emit('account/waiting', true)
          if (answered === 'yes') {
            keeping = true
            const signedIn = await this.keep(tokens, key, account)
            open = false
            return signedIn
          }
          open = false
          const ended = await this.end(tokens.refreshToken)
          const tail = ended
            ? 'Its session was ended at PerkOS.'
            : 'PerkOS could not be told to end its session: nothing on this computer keeps it, and it runs out on its own.'
          const head = answered === 'no'
            ? 'This computer was not signed in.'
            : answered === 'silent' ? 'Nobody answered in time, so this computer was not signed in.' : 'The sign-in was cancelled.'
          throw new Error(`${head} ${tail}`)
        } catch (problem) {
          // An answer with no identity in it, an identity that does not check out, a question that could not be
          // shown, a keychain or a file that refuses.
          if (open && held !== undefined) {
            try {
              // What keeping had put away before it failed is taken back: a session ended there is not kept here.
              if (keeping) this.forget()
              // Said before the service is asked, which can take it a while: no code and no question waits any
              // more, and nothing is left to cancel.
              if (!this.finishing) {
                this.showing = undefined
                this.finishing = true
                this.ctx.emit('account/waiting', true)
              }
            } finally {
              // Whatever a listener makes of that, the session is ended.
              await this.end(held)
            }
          }
          throw problem
        }
      }
      const error = field(said, 'error')
      if (error === 'authorization_pending') continue
      if (error === 'slow_down') { gap += this.config.codePollMs === undefined ? SLOWER_MS : this.config.codePollMs; continue }
      if (error === 'access_denied') throw new Error('The sign-in was refused on the page. Nothing changed on this computer.')
      if (error === 'expired_token') break
      // The service having trouble leaves an approved code approved: it is asked again.
      if (answer.status >= 500) continue
      throw new Error(described(said) ?? 'PerkOS could not finish the sign-in. Try again.')
    }
    throw new Error('Nobody approved the code in time. Start again to get a new one.')
  }

  /**
   * Wait on `127.0.0.1` for the browser to come back, once. Only the answer that carries this sign-in's `state`
   * counts: any other page on the computer could call the address, but none knows the state.
   */
  private async listen(state: string, signal?: AbortSignal): Promise<{ redirect: string; code: Promise<string>; close(): void }> {
    let settle: { resolve(code: string): void; reject(error: Error): void } | undefined
    const code = new Promise<string>((resolve, reject) => { settle = { resolve, reject } })
    // Silent: nobody may be waiting on it when the listener itself fails to start; whoever waits gets the error.
    code.catch(() => undefined)
    let address = ''
    const server: Server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const answer = (status: number, title: string, line: string): void => {
        // One answer per connection, so the browser has its page before the listener goes away.
        response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
        response.end(page(title, line))
      }
      // The address is only ever reached by its number: a name that points here is another site's page.
      if (request.method !== 'GET' || url.pathname !== '/callback' || request.headers.host !== address) return answer(404, 'Nothing here', 'This address only finishes a sign-in to PerkOS Runtime.')
      const given = Buffer.from(url.searchParams.get('state') ?? '')
      const expected = Buffer.from(state)
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return answer(400, 'This sign-in did not start in PerkOS Runtime', 'Go back to the app and choose Sign in to PerkOS again.')
      if (url.searchParams.has('error')) {
        answer(200, 'You did not sign in', 'You can close this tab and go back to PerkOS Runtime.')
        settle?.reject(new Error('You did not finish signing in. Nothing changed on this computer.'))
        return
      }
      const value = url.searchParams.get('code') ?? ''
      if (value === '') return answer(400, 'The sign-in came back empty', 'Go back to the app and choose Sign in to PerkOS again.')
      answer(200, 'You are signed in', 'You can close this tab and go back to PerkOS Runtime.')
      settle?.resolve(value)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    address = `127.0.0.1:${(server.address() as AddressInfo).port}`
    const timer = setTimeout(() => settle?.reject(new Error('The sign-in was not finished in the browser in time. Choose Sign in to PerkOS again.')), this.config.waitMs ?? SIGN_IN_WAIT_MS)
    const stopped = (): void => settle?.reject(new Error('The sign-in was cancelled.'))
    signal?.addEventListener('abort', stopped, { once: true })
    this.closing.signal.addEventListener('abort', stopped, { once: true })
    if (signal?.aborted === true || this.closing.signal.aborted) stopped()
    return {
      redirect: `http://${address}/callback`,
      code,
      close: () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', stopped)
        this.closing.signal.removeEventListener('abort', stopped)
        // No new connection is taken; one that is still being answered gets a moment to finish.
        server.close()
        setTimeout(() => server.closeAllConnections(), 2_000).unref()
      },
    }
  }

  /**
   * Exchange the one-use code, with the answer to the challenge, for the session. The request is signed with
   * this computer's key and says which computer this is, so the session is tied to it.
   */
  private async exchange(code: string, verifier: string, redirect: string, key: NodeKey | undefined): Promise<Session> {
    const node = this.ctx.get('nodes')?.self()
    let response: Response
    try {
      response = await fetch(`${this.issuer}/oauth2/token`, {
        method: 'POST',
        headers: this.asking(key),
        body: JSON.stringify({
          grant_type: 'authorization_code', code, code_verifier: verifier, client_id: ACCOUNT_CLIENT, redirect_uri: redirect,
          // What the account will call this computer in its list.
          ...(key === undefined ? {} : { node_name: (node?.name ?? computerName()).slice(0, 64), ...(node === undefined ? {} : { node_id: node.id }) }),
        }),
        signal: AbortSignal.timeout(20_000),
      })
    } catch {
      throw new Error('Cannot reach PerkOS to finish signing in. Check the connection and try again.')
    }
    // Silent: a body that is not JSON is read as no answer, which the checks below refuse with their own message.
    const body: unknown = await response.json().catch(() => undefined)
    if (!response.ok) throw new Error(described(body) ?? 'PerkOS could not finish the sign-in. Try again.')
    return this.session(body)
  }

  /**
   * Read who signed in from the identity token, after checking the sign-in service signed it for this app.
   * @param token - the `id_token` of the exchange.
   */
  private async identity(token: string): Promise<AccountView> {
    const refused = new Error('PerkOS answered with an identity this app cannot verify. Nobody was signed in.')
    const { claims } = await this.signed(token)
    const audience = field(claims, 'aud')
    const expires = field(claims, 'exp')
    const wallet = field(claims, 'sub')
    if (field(claims, 'iss') !== this.issuer || !(audience === ACCOUNT_CLIENT || (Array.isArray(audience) && audience.includes(ACCOUNT_CLIENT)))) throw refused
    if (typeof expires !== 'number' || expires * 1000 <= Date.now() || typeof wallet !== 'string' || wallet === '' || wallet.length > 128) throw refused
    const family = field(claims, 'wallet_chain')
    // A token from before families were named is an EVM wallet's. The address is kept as written: only EVM ignores case.
    const chain = family === undefined ? 'evm' : family
    if (!WALLET_CHAINS.includes(chain as WalletChain)) throw refused
    return { wallet, chain: chain as WalletChain, signedInAt: Date.now() }
  }

  /**
   * What a token of the sign-in service says, after checking the service signed it with one of its published keys.
   * @param token - a compact JWT.
   * @param offline - when the service cannot be reached, check with the keys it gave before.
   * @throws when it is not signed by the service, or the service's keys cannot be had.
   */
  private async signed(token: string, offline = false): Promise<{ header: unknown; claims: unknown }> {
    const refused = new Error('PerkOS answered with an identity this app cannot verify. Nobody was signed in.')
    const [head, body, signature] = token.split('.')
    if (head === undefined || body === undefined || signature === undefined) throw refused
    let header: unknown
    let claims: unknown
    try {
      header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'))
      claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    } catch { throw refused }
    if (field(header, 'alg') !== ES256) throw refused
    const kid = field(header, 'kid')
    const named = (keys: unknown[]): unknown => keys.find(key => field(key, 'kid') === kid && field(key, 'kty') === 'EC' && field(key, 'crv') === P256)
    let jwk = named(await this.publicKeys(offline, false))
    // A key this computer has not seen may be a new one of the service: ask once more before refusing.
    if (jwk === undefined) jwk = named(await this.publicKeys(offline, true))
    if (jwk === undefined) throw refused
    let signed = false
    try {
      signed = verify('sha256', Buffer.from(`${head}.${body}`), { key: createPublicKey({ key: jwk, format: 'jwk' } as Parameters<typeof createPublicKey>[0]), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))
    } catch { throw refused }
    if (!signed) throw refused
    return { header, claims }
  }

  /**
   * The sign-in service's public keys. They are asked from the service, used for a few minutes, and written
   * down, so two computers with no connection can still check each other's statements with the last ones known.
   * @param offline - use the ones written down when the service cannot be reached.
   * @param again - ask the service even when the ones in hand are recent.
   */
  private async publicKeys(offline: boolean, again: boolean): Promise<unknown[]> {
    // Keys asked a moment ago are the newest there are: a statement that names an unknown one does not get the service asked each time.
    if (this.serviceKeys !== undefined && Date.now() - this.serviceKeys.at < (again ? ASK_AGAIN_MS : KEYS_FRESH_MS)) return this.serviceKeys.keys
    try {
      const keys = field(await (await fetch(`${this.issuer}/jwks.json`, { signal: AbortSignal.timeout(offline ? 6_000 : 20_000) })).json(), 'keys')
      if (!Array.isArray(keys)) throw new Error('The service sent no keys.')
      this.serviceKeys = { keys, at: Date.now() }
      try { writeJson(this.keysFile, { keys }) } catch { /* They are still in hand for this run. */ }
      return keys
    } catch {
      if (offline) {
        let kept: unknown
        try { kept = field(readJson(this.keysFile, undefined), 'keys') } catch { kept = undefined }
        if (Array.isArray(kept)) return kept
      }
      throw new Error('Cannot reach PerkOS to check who signed in. Check the connection and try again.')
    }
  }
}
