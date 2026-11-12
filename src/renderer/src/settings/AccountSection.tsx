import { useEffect, useState } from 'react'
import type { AccountStatus, WalletChain } from '../../../shared/contract'
import { useOnDevice } from '../remote/device'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/** The wallet's family in words people use. */
const FAMILY: Record<WalletChain, string> = { evm: 'Ethereum wallet', solana: 'Solana wallet', stellar: 'Stellar wallet' }

const short = (wallet: string): string => (wallet.length > 14 ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : wallet)

/**
 * The person's PerkOS account on this computer: who is signed in, and a way to sign in or out. Optional: the app
 * works the same without one. Signing in opens the system browser, so it is done at the computer itself; a paired
 * phone or browser sees who is signed in and is offered nothing.
 */
export function AccountSection() {
  const [status, setStatus] = useState<AccountStatus | undefined>()
  const [error, setError] = useState<string | undefined>()
  const onDevice = useOnDevice()

  const load = (): void => {
    window.perkos.account.status().then(setStatus, () => undefined)
  }
  useEffect(() => {
    load()
    return window.perkos.onEvent(event => {
      if (event.type === 'account') load()
    })
  }, [])

  const signIn = (): void => {
    setError(undefined)
    setStatus(current => (current === undefined ? current : { ...current, signingIn: true }))
    window.perkos.account.signIn().catch((failure: unknown) => setError(reason(failure))).finally(load)
  }
  const signOut = (): void => {
    setError(undefined)
    window.perkos.account.signOut().then(load, (failure: unknown) => setError(reason(failure)))
  }

  const account = status?.account
  return (
    <>
      <div className="conn-section-head profile-setup">
        <h3 id="account-title">PerkOS account</h3>
        <p>{account === undefined ? 'Optional. Signing in says whose computer this is; the app works the same without it.' : 'This computer is signed in to PerkOS.'}</p>
      </div>
      {account !== undefined && (
        <div className="account-who">
          <code title={account.wallet}>{short(account.wallet)}</code>
          <span className="hint">{FAMILY[account.chain]} · signed in {new Date(account.signedInAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</span>
        </div>
      )}
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
      <div className="profile-actions">
        {status === undefined
          ? <span className="hint">Checking…</span>
          : account !== undefined
            ? !onDevice && <button type="button" className="ghost" onClick={signOut}>Sign out</button>
            : onDevice
              ? <span className="hint">Sign in on the computer itself, in Settings.</span>
              : status.signingIn
                ? (
                  <>
                    <span className="hint" role="status">Finish signing in in your browser. This waits for you.</span>
                    <button type="button" className="ghost" onClick={() => void window.perkos.account.cancelSignIn()}>Cancel</button>
                  </>
                )
                : status.canSignIn
                  ? <button type="button" className="primary" onClick={signIn}>Sign in to PerkOS</button>
                  : <span className="hint">Signing in is not available yet.</span>}
      </div>
    </>
  )
}
