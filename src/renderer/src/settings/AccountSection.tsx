import { ExternalLink } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { AccountStatus, WalletChain } from '../../../shared/contract'
import { useOnDevice } from '../remote/device'
import { AccountComputers } from './AccountComputers'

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
  // True from the moment the person presses Cancel until that sign-in ends: giving up is not a failure to report.
  const cancelled = useRef(false)

  const load = (): void => {
    window.perkos.account.status().then(setStatus, () => undefined)
  }
  useEffect(() => {
    load()
    // Someone signed in or out, or a sign-in started or stopped waiting. This view may not be the one that
    // started it (Settings was closed and opened again meanwhile), so it asks instead of assuming.
    return window.perkos.onEvent(event => {
      if (event.type === 'account' || event.type === 'account/waiting') load()
    })
  }, [])

  const signIn = (): void => {
    setError(undefined)
    cancelled.current = false
    setStatus(current => (current === undefined ? current : { ...current, signingIn: true }))
    window.perkos.account.signIn()
      .catch((failure: unknown) => { if (!cancelled.current) setError(reason(failure)) })
      .finally(() => { cancelled.current = false; load() })
  }
  const cancel = (): void => {
    cancelled.current = true
    // Asked again afterwards, so the view answers even when another view started this sign-in.
    window.perkos.account.cancelSignIn().then(load, (failure: unknown) => { setError(reason(failure)); load() })
  }
  const signOut = (): void => {
    setError(undefined)
    window.perkos.account.signOut().then(load, (failure: unknown) => setError(reason(failure)))
  }

  const account = status?.account
  const page = status?.accountPage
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
      {/* Read with this computer's own session, so it is shown at the computer itself. */}
      {account !== undefined && !onDevice && <AccountComputers signedInAt={account.signedInAt} />}
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
      <div className="profile-actions">
        {status === undefined
          ? <span className="hint">Checking…</span>
          : account !== undefined
            ? !onDevice && (
              <>
                {/* The page is the sign-in service's own: taking a computer or a session out is done there, with the wallet. */}
                {page !== undefined && <button type="button" className="ghost icon-label" onClick={() => void window.perkos.openExternal(page)} title="Opens in your browser. Changes there ask for your wallet."><ExternalLink aria-hidden="true" />Manage sessions and computers</button>}
                <button type="button" className="ghost" onClick={signOut}>Sign out</button>
              </>
            )
            : onDevice
              ? <span className="hint">Sign in on the computer itself, in Settings.</span>
              : status.signingIn
                ? (
                  <>
                    <span className="hint" role="status">Finish signing in in your browser. This waits for you.</span>
                    <button type="button" className="ghost" onClick={cancel}>Cancel</button>
                  </>
                )
                : status.canSignIn
                  ? <button type="button" className="primary" onClick={signIn}>Sign in to PerkOS</button>
                  : <span className="hint">Signing in is not available yet.</span>}
      </div>
    </>
  )
}
