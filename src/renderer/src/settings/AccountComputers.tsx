import { useEffect, useState } from 'react'
import type { AccountComputer } from '../../../shared/contract'

const day = (at: number): string => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

/** When a computer was last seen, the way a person says it. */
function seen(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 2) return 'seen just now'
  if (minutes < 60) return `seen ${minutes} minutes ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `seen ${hours} ${hours === 1 ? 'hour' : 'hours'} ago`
  return `seen ${day(at)}`
}

/**
 * The computers of the person's PerkOS account, as the sign-in service lists them, and which one is this. Read
 * only: taking a computer out of the account is the person's own act, done with their wallet, not from here.
 *
 * @param signedInAt - when this computer signed in; a new sign-in reads the list again.
 */
export function AccountComputers({ signedInAt }: { signedInAt: number }) {
  const [computers, setComputers] = useState<AccountComputer[] | undefined>()
  const [problem, setProblem] = useState<string | undefined>()

  useEffect(() => {
    let current = true
    setComputers(undefined)
    setProblem(undefined)
    window.perkos.account.computers().then(
      list => { if (current) setComputers(list) },
      (failure: unknown) => { if (current) setProblem(failure instanceof Error ? failure.message : String(failure)) },
    )
    return () => { current = false }
  }, [signedInAt])

  const now = Date.now()
  return (
    <div className="account-computers">
      <div className="conn-eyebrow" id="account-computers-title">Computers in this account</div>
      {problem !== undefined
        ? <p className="hint">{problem}</p>
        : computers === undefined
          ? <p className="hint" role="status">Reading the list…</p>
          : (
            <>
              {computers.length > 0 && (
                <ul aria-labelledby="account-computers-title">
                  {computers.map(computer => (
                    <li key={computer.id} data-current={computer.current}>
                      <div className="option-head">
                        <strong>{computer.name}</strong>
                        {computer.current && <span className="option-tag ok">This computer</span>}
                      </div>
                      <div className="option-where">
                        First signed in {day(computer.firstSeenAt)}{computer.lastSeenAt === undefined ? '' : ` · ${seen(computer.lastSeenAt, now)}`}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {!computers.some(computer => computer.current) && (
                <p className="hint">
                  {computers.length === 0 ? 'No computer is listed yet. ' : 'This computer is not in the list. '}
                  Sign out and sign in again here to add it: it signed in before computers were listed.
                </p>
              )}
            </>
          )}
    </div>
  )
}
