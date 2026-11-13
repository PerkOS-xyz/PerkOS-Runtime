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
 * The session's refresh token is kept in the system keychain (the `secrets`
 * service). `<dataDir>/account.json` holds only who signed in, so the app
 * opens and shows the account with no connection. The app never sees the
 * wallet's key or the sign-in page's own session.
 */
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { AccountStatus, AccountView, WalletChain } from '../../shared/contract'
import { field } from './json'
import type {} from './secrets'
import { readJson, writeJson } from './store'

/** The public client this app is to the sign-in service. It has no secret: a desktop app cannot keep one. */
export const ACCOUNT_CLIENT = 'perkos-runtime'
/** How long the browser has to come back before the sign-in is given up. */
export const SIGN_IN_WAIT_MS = 5 * 60_000
/** Where the refresh token is kept in the keychain. */
const REFRESH = 'account/refresh'

/** The wallet families a person signs in with. Only an EVM address ignores case; the others are kept as written. */
export const WALLET_CHAINS: readonly WalletChain[] = ['evm', 'solana', 'stellar']
export type { AccountStatus, AccountView, WalletChain }
/** How long what the service says about its sign-in page is believed before it is asked again. */
const PAGE_KNOWN_MS = 5 * 60_000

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
  }
}

const base64url = (data: Buffer): string => data.toString('base64url')

/** The page the browser shows when it comes back; nothing in it comes from the request. */
function page(title: string, line: string): string {
  return `<!doctype html><meta charset="utf-8"><title>PerkOS Runtime</title><body style="font-family:system-ui;background:#0e0b0a;color:#f4ede8;display:grid;place-items:center;height:100vh;margin:0"><main style="text-align:center"><h1 style="font-size:20px">${title}</h1><p style="color:#b8aca5">${line}</p></main>`
}

/** A sentence from the service's error, when it sent a short one. */
function described(body: unknown): string | undefined {
  const text = field(body, 'error_description')
  return typeof text === 'string' && text.length > 0 && text.length <= 200 ? text : undefined
}

export class Account extends Service {
  static readonly inject = ['secrets']
  private readonly file: string
  private readonly issuer: string
  /** What the issuer last said about its sign-in page, and when. */
  private page: { url: string | undefined; at: number } | undefined
  /** Gives up the sign-in that is waiting, when the person cancels it. */
  private giveUp: AbortController | undefined
  private current: AccountView | undefined
  private waiting: Promise<AccountView> | undefined
  /** Ends a sign-in that is still waiting for the browser when the app closes. */
  private readonly closing = new AbortController()

  constructor(ctx: Context, private readonly config: AccountConfig) {
    super(ctx, 'account')
    this.file = join(config.dataDir, 'account.json')
    this.issuer = (config.issuer ?? 'https://oauth.perkos.xyz').replace(/\/+$/, '')
    this.current = this.read()
    ctx.effect(() => () => this.closing.abort())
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
    const canSignIn = this.config.openUrl !== undefined && (await this.signInPage()) !== undefined
    return { ...(account === undefined ? {} : { account }), canSignIn, signingIn: this.waiting !== undefined }
  }

  /**
   * The page a person signs in on, as the issuer's own metadata names it. The service lists it only where the
   * page really answers, so the app offers to sign in only when it can be done.
   * @returns the page's address, or undefined while there is none or the service cannot be reached.
   */
  private async signInPage(): Promise<string | undefined> {
    if (this.config.authorizeUrl !== undefined) return this.config.authorizeUrl
    if (this.page !== undefined && Date.now() - this.page.at < PAGE_KNOWN_MS) return this.page.url
    let url: string | undefined
    try {
      const metadata: unknown = await (await fetch(`${this.issuer}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(8_000) })).json()
      const endpoint = field(metadata, 'authorization_endpoint')
      const grants = field(metadata, 'grant_types_supported')
      // A page reached without encryption could be anyone's. Only a service on this computer is taken that way.
      const safe = typeof endpoint === 'string' && (new URL(endpoint).protocol === 'https:' || /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(this.issuer))
      if (safe && Array.isArray(grants) && grants.includes('authorization_code')) url = endpoint
    } catch { /* Not reachable, or not a sign-in service: there is no page to offer. */ }
    this.page = { url, at: Date.now() }
    return url
  }

  /**
   * Sign in through the system browser. One sign-in waits at a time; asking again while one waits joins it.
   * @param signal - gives up, such as when the app closes.
   * @returns who signed in.
   */
  signIn(signal?: AbortSignal): Promise<AccountView> {
    if (this.waiting === undefined) {
      const giveUp = new AbortController()
      this.giveUp = giveUp
      this.waiting = this.browserSignIn(signal === undefined ? giveUp.signal : AbortSignal.any([signal, giveUp.signal])).finally(() => {
        this.waiting = undefined
        if (this.giveUp === giveUp) this.giveUp = undefined
        // Nobody is left to tell when the app itself is closing.
        if (!this.closing.signal.aborted) this.ctx.emit('account/waiting', false)
      })
      this.ctx.emit('account/waiting', true)
    }
    return this.waiting
  }

  /** Give up the sign-in that is waiting in the browser, if one is. */
  cancelSignIn(): void {
    this.giveUp?.abort()
  }

  /** Forget the session on this computer. Nothing else the app keeps is removed. */
  signOut(): void {
    this.ctx.secrets.delete(REFRESH)
    if (existsSync(this.file)) rmSync(this.file)
    if (this.current === undefined) return
    this.current = undefined
    this.ctx.emit('account/changed', undefined)
  }

  private async browserSignIn(signal?: AbortSignal): Promise<AccountView> {
    const open = this.config.openUrl
    if (open === undefined) throw new Error('This computer cannot open a browser to sign in.')
    const page = await this.signInPage()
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
      const tokens = await this.exchange(code, verifier, back.redirect)
      const account = await this.identity(tokens.idToken)
      await this.ctx.secrets.set(REFRESH, tokens.refreshToken)
      writeJson(this.file, account)
      this.current = account
      this.ctx.emit('account/changed', { ...account })
      return { ...account }
    } finally {
      back.close()
    }
  }

  /**
   * Wait on `127.0.0.1` for the browser to come back, once. Only the answer that carries this sign-in's `state`
   * counts: any other page on the computer could call the address, but none knows the state.
   */
  private async listen(state: string, signal?: AbortSignal): Promise<{ redirect: string; code: Promise<string>; close(): void }> {
    let settle: { resolve(code: string): void; reject(error: Error): void } | undefined
    const code = new Promise<string>((resolve, reject) => { settle = { resolve, reject } })
    // Nobody may be waiting on it when the listener itself fails to start.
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

  /** Exchange the one-use code, with the answer to the challenge, for the session. */
  private async exchange(code: string, verifier: string, redirect: string): Promise<{ idToken: string; refreshToken: string }> {
    let response: Response
    try {
      response = await fetch(`${this.issuer}/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: ACCOUNT_CLIENT, redirect_uri: redirect }),
        signal: AbortSignal.timeout(20_000),
      })
    } catch {
      throw new Error('Cannot reach PerkOS to finish signing in. Check the connection and try again.')
    }
    const body: unknown = await response.json().catch(() => undefined)
    if (!response.ok) throw new Error(described(body) ?? 'PerkOS could not finish the sign-in. Try again.')
    const idToken = field(body, 'id_token')
    const refreshToken = field(body, 'refresh_token')
    if (typeof idToken !== 'string' || typeof refreshToken !== 'string' || refreshToken === '') throw new Error('PerkOS answered the sign-in without a session. Try again.')
    return { idToken, refreshToken }
  }

  /**
   * Read who signed in from the identity token, after checking the sign-in service signed it for this app.
   * @param token - the `id_token` of the exchange.
   */
  private async identity(token: string): Promise<AccountView> {
    const refused = new Error('PerkOS answered with an identity this app cannot verify. Nobody was signed in.')
    const [head, body, signature] = token.split('.')
    if (head === undefined || body === undefined || signature === undefined) throw refused
    let header: unknown
    let claims: unknown
    try {
      header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'))
      claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    } catch { throw refused }
    if (field(header, 'alg') !== 'ES256') throw refused
    let keys: unknown
    try {
      keys = field(await (await fetch(`${this.issuer}/jwks.json`, { signal: AbortSignal.timeout(20_000) })).json(), 'keys')
    } catch {
      throw new Error('Cannot reach PerkOS to check who signed in. Check the connection and try again.')
    }
    const kid = field(header, 'kid')
    const jwk = (Array.isArray(keys) ? keys : []).find(key => field(key, 'kid') === kid && field(key, 'kty') === 'EC' && field(key, 'crv') === 'P-256')
    if (jwk === undefined) throw refused
    let signed = false
    try {
      signed = verify('sha256', Buffer.from(`${head}.${body}`), { key: createPublicKey({ key: jwk, format: 'jwk' } as Parameters<typeof createPublicKey>[0]), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))
    } catch { throw refused }
    const audience = field(claims, 'aud')
    const expires = field(claims, 'exp')
    const wallet = field(claims, 'sub')
    if (!signed || field(claims, 'iss') !== this.issuer || !(audience === ACCOUNT_CLIENT || (Array.isArray(audience) && audience.includes(ACCOUNT_CLIENT)))) throw refused
    if (typeof expires !== 'number' || expires * 1000 <= Date.now() || typeof wallet !== 'string' || wallet === '' || wallet.length > 128) throw refused
    const family = field(claims, 'wallet_chain')
    // A token from before families were named is an EVM wallet's. The address is kept as written: only EVM ignores case.
    const chain = family === undefined ? 'evm' : family
    if (!WALLET_CHAINS.includes(chain as WalletChain)) throw refused
    return { wallet, chain: chain as WalletChain, signedInAt: Date.now() }
  }
}
