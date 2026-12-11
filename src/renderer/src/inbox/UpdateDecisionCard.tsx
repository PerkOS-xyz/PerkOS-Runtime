import React, { useId, useState } from 'react'
import type { ComputerUpdateAnswer, ComputerVersion, NodeView, UpdateRelease } from '../../../shared/contract'
import { formatBuildVersion, updateWaitLine } from '../../../shared/build-version'
import { agoText } from '../../../shared/recap'
import { readUpdateRelease, updateReleaseId } from '../../../shared/update-release'

type UpdateComputer = ComputerVersion & { id: string; name: string; canApprove: boolean; offline: boolean }
export type UpdateDecision = { id: string; release: UpdateRelease; computers: UpdateComputer[]; since?: number | undefined }

export function collectUpdateDecisions(localId: string | undefined, local: ComputerVersion & { name?: string },
  nodes: NodeView[]): UpdateDecision[] {
  const computers: UpdateComputer[] = [
    ...(localId === undefined ? [] : [{ ...local, id: localId, name: local.name ?? 'This computer', canApprove: true, offline: false }]),
    ...nodes.filter(node => node.permissionEnded === undefined).map(node => ({
      ...node, canApprove: node.canApproveUpdateRelease === true && node.state === 'online', offline: node.state === 'offline',
    })),
  ]
  const groups = new Map<string, UpdateDecision>()
  for (const computer of computers) {
    const release = readUpdateRelease(computer.updateRelease)
    if (release === undefined || computer.versionCommit === release.commit) continue
    const id = updateReleaseId(release)
    const current = groups.get(id)
    if (current === undefined) groups.set(id, { id, release, computers: [computer] })
    else current.computers.push(computer)
  }
  return [...groups.values()].flatMap(group => {
    const pending = group.computers.filter(computer => needsApproval(computer) || computer.updateFailedCommit === group.release.commit)
    if (pending.length === 0) return []
    const dates = pending.map(computer => computer.updatePendingSince)
      .filter((date): date is number => date !== undefined && Number.isFinite(date) && date > 0)
    return [{ ...group, since: dates.length === 0 ? undefined : Math.min(...dates) }]
  })
}

function needsApproval(computer: UpdateComputer): boolean {
  return computer.updateWaitReason === 'approval'
}

function canSelect(computer: UpdateComputer): boolean {
  return computer.canApprove && !computer.updateBlocked && (needsApproval(computer)
    || computer.updateFailedCommit === computer.updateRelease?.commit && computer.updateWaitReason !== 'installing')
}

const answerLine: Record<ComputerUpdateAnswer['answer'], string> = {
  updating: 'Installing',
  'after-runs': 'Approved · waiting for current work',
  'up-to-date': 'Already installed',
  'no-answer': 'No acknowledgement from this computer',
  unsupported: 'Update this computer from its own window',
  unavailable: 'Could not queue the update. Check the version and connection.',
}

function computerLine(computer: UpdateComputer): string {
  if (computer.offline) return 'Offline'
  if (computer.updateBlocked === 'not on main') return 'Update blocked · switch the Runtime checkout to main'
  if (computer.updateBlocked === 'uncommitted changes') return 'Update blocked · the Runtime checkout has uncommitted changes'
  if (needsApproval(computer)) return computer.canApprove ? 'Approval required · no verified checks for this commit'
    : 'Approve from this computer’s own window'
  if (computer.updateFailedCommit === computer.updateRelease?.commit && computer.updateError) return computer.updateError
  return updateWaitLine(computer, Date.now()) ?? 'Update available'
}

export function UpdateDecisionCard({ decision }: { decision: UpdateDecision }) {
  const title = useId()
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [answers, setAnswers] = useState<ComputerUpdateAnswer[]>([])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const { release, computers } = decision
  const since = new Date(decision.since ?? 0)
  const targets = computers.filter(node => canSelect(node) && selected.has(node.id))
  async function approve() {
    if (targets.length === 0 || pending) return
    setError('')
    setPending(true)
    try {
      const result = await window.perkos.nodes.approveUpdateRelease(release, targets.map(node => node.id))
      if (result !== null) {
        setAnswers(previous => [...previous.filter(answer => !result.some(each => each.id === answer.id)), ...result])
        setSelected(previous => {
          const next = new Set(previous)
          for (const answer of result) if (['after-runs', 'up-to-date', 'updating'].includes(answer.answer)) next.delete(answer.id)
          return next
        })
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setPending(false)
    }
  }

  return <li className="inbox-row inbox-update" data-inbox-row={decision.id} tabIndex={-1} aria-labelledby={title}>
    <h2 id={title}>Runtime update · {release.commit.slice(0, 7)}</h2>
    <p className="inbox-context">
      <span>{release.repository} · <code>{release.commit}</code></span>
      {since.getTime() > 0 && <time dateTime={since.toISOString()} title={since.toLocaleString()}>{agoText(since.getTime(), Date.now())}</time>}
    </p>
    <fieldset disabled={pending}>
      <legend>Computers</legend>
      {computers.map(computer => {
        const answer = answers.find(each => each.id === computer.id)
        const status = answer === undefined || computer.updateFailedCommit === release.commit
          ? computerLine(computer) : answerLine[answer.answer]
        return <label key={computer.id}>
          <input type="checkbox" disabled={!canSelect(computer)} checked={canSelect(computer) && selected.has(computer.id)}
            onChange={event => {
              const checked = event.currentTarget.checked
              setSelected(previous => {
                const next = new Set(previous)
                if (checked) next.add(computer.id)
                else next.delete(computer.id)
                return next
              })
            }} />
          <span><strong>{computer.name}</strong>
            <small>{formatBuildVersion(computer.version)} · {status}</small>
          </span>
        </label>
      })}
    </fieldset>
    {error && <p role="alert">{error}</p>}
    <div className="inbox-controls">
      <button type="button" disabled={pending || targets.length === 0} onClick={() => void approve()}>
        {pending ? 'Waiting for approval…' : 'Review and approve update'}
      </button>
    </div>
  </li>
}
