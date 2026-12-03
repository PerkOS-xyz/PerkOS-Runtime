import { type ComponentProps, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Bell } from 'lucide-react'
import { isTaskStopProposal, sparkyChatId } from '../../../shared/chats'
import type { ChatMessage, DiskAlert, MergeStall, ProjectCleanupOffer } from '../../../shared/contract'
import { ProposalCard } from '../chat/ProposalCard'
import { ProjectCleanupCard } from './ProjectCleanupCard'
import { atTheWindow } from './SparkyCards'
import { SparkyNotes } from './SparkyNotes'

type ComputerAlert = { id: string; text: string }

export function useDiskAlerts(): ComputerAlert[] {
  const [alerts, setAlerts] = useState<DiskAlert[]>([])
  useEffect(() => {
    if (!window.perkos?.health?.disk) return
    let current = true
    const off = window.perkos.onEvent(event => {
      if (event.type !== 'health/disk') return
      current = false
      setAlerts(event.alerts)
    })
    // Silent: A connected window can still receive disk alerts if the initial read fails.
    void window.perkos.health.disk().then(alerts => {
      if (current) setAlerts(alerts)
    }).catch(() => undefined)
    return () => { current = false; off() }
  }, [])
  return alerts.map(({ nodeId, text }) => ({ id: 'disk:' + nodeId, text }))
}

function ComputerAlerts({ alerts, onOpen }: { alerts: readonly ComputerAlert[]; onOpen: (() => void) | undefined }) {
  return <section aria-label="Computers">
    <div className="project-notifications-row-title project-notifications-computers-title">
      <strong>Computers</strong><span className="sparky-notes-count">{alerts.length}</span>
    </div>
    <ul className="project-notifications-computers-list">
      {alerts.map(({ id, text }) => <li key={id}>{onOpen === undefined
        ? <span className="project-notifications-row-alert">{text}</span>
        : <button type="button" className="ghost project-notifications-row" onClick={onOpen}>
          <span className="project-notifications-row-alert">{text}</span>
        </button>}
      </li>)}
    </ul>
  </section>
}

export function ProjectNotifications({ count, open, onToggle, onOpen, onOpenComputers, mergeStall, cleanupOffer, update, ...notes }: Omit<ComponentProps<typeof SparkyNotes>, 'inNotifications' | 'hideEmpty'> & {
  update?: ReactNode
  mergeStall?: MergeStall | undefined
  cleanupOffer?: ProjectCleanupOffer | undefined
  onOpenComputers?: (() => void) | undefined
  count: number
  open: boolean
  onToggle: (open: boolean) => void
}) {
  const { projectId, tasks } = notes
  const diskAlerts = useDiskAlerts()
  const [proposals, setProposals] = useState<ChatMessage[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const request = useRef(0)
  const refresh = useCallback(async () => {
    const version = ++request.current
    if (!atTheWindow()) return
    const history = await window.perkos.projects?.sparky?.history(projectId)
    if (version === request.current && history !== undefined) {
      setProposals(history.filter(message => isTaskStopProposal(message.id) && message.card?.kind === 'proposal' && message.card.available).reverse())
    }
  }, [projectId])
  useEffect(() => {
    void refresh().catch(() => undefined)
    return () => { ++request.current }
  }, [open, refresh, tasks])
  useEffect(() => {
    if (!atTheWindow() || window.perkos.projects?.sparky?.history === undefined) return
    const off = window.perkos.onEvent(event => {
      if (event.type === 'turn/done' && event.chatId === sparkyChatId(projectId)
        && (event.message.card?.kind === 'proposal' || event.message.sparkyProposalResult !== undefined)) {
        void refresh().catch(() => undefined)
      }
    })
    return off
  }, [projectId, refresh])
  async function decide(ids: string[], accept: boolean): Promise<void> {
    setBusy(true)
    setError(undefined)
    try {
      for (const id of ids) {
        try {
          await window.perkos.projects.sparky.decideProposal(projectId, id, accept, 'button')
          setProposals(current => current.filter(message => message.id !== id))
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      }
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return <Notifications count={count + proposals.length + diskAlerts.length + Number(cleanupOffer !== undefined) + Number(update != null)} label="Project notifications" open={open} onToggle={onToggle}>
    {open && update}
    {open && diskAlerts.length > 0 && <ComputerAlerts alerts={diskAlerts} onOpen={onOpenComputers === undefined ? undefined : () => { onToggle(false); onOpenComputers() }} />}
    {open && cleanupOffer && <ProjectCleanupCard key={cleanupOffer.id} projectId={projectId} offer={cleanupOffer} />}
    {open && (proposals.length > 0 || error !== undefined) && <section className="sparky-notes sparky-proposal-notices" aria-label="Sparky proposals">
      {proposals.length > 0 && <header>
        <strong>Sparky proposals</strong>
        <button type="button" className="ghost" disabled={busy}
          onClick={() => void decide(proposals.flatMap(message => message.id === undefined ? [] : [message.id]), false)}>Dismiss all proposals</button>
      </header>}
      {proposals.map(({ id, at, card }) => id !== undefined && card?.kind === 'proposal' &&
        <ProposalCard key={id} proposal={card} at={at} active notification blockedReason={busy ? 'Updating proposals…' : undefined}
          onDecision={accept => void decide([id], accept)} />)}
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
    </section>}
    {open && mergeStall !== undefined && <section className="sparky-notes" aria-label="Merge turn stalled">
      <header><strong>Merge turn stalled</strong></header>
      <p>{mergeStall.text}</p>
    </section>}
    <SparkyNotes {...notes} inNotifications hideEmpty={proposals.length > 0 || mergeStall !== undefined || diskAlerts.length > 0 || cleanupOffer !== undefined || update != null} onOpen={task => { onToggle(false); onOpen(task) }} />
  </Notifications>
}

export function AllProjectNotifications({ groups, computerAlerts, onOpen, onOpenComputers, update }: {
  update?: ReactNode
  groups: { projectId: string; name: string; alerts: { id: string; text: string }[]; cleanupOffer?: ProjectCleanupOffer | undefined }[]
  computerAlerts: readonly ComputerAlert[]
  onOpen: (projectId: string) => void
  onOpenComputers: () => void
}) {
  const [open, setOpen] = useState(false)
  const groupCount = (group: (typeof groups)[number]): number => group.alerts.length + Number(group.cleanupOffer !== undefined)
  const count = groups.reduce((total, group) => total + groupCount(group), computerAlerts.length + Number(update != null))
  return <Notifications count={count} label="Notifications across projects" open={open} onToggle={setOpen}>
    {open && (count === 0
      ? <p className="sparky-notes-empty">No project alerts need you.</p>
      : <ul className="project-notifications-list">
        {update != null && <li>{update}</li>}
        {computerAlerts.length > 0 && <li><ComputerAlerts alerts={computerAlerts} onOpen={() => { setOpen(false); onOpenComputers() }} /></li>}
        {groups.map(group => <li key={group.projectId}>
          <button type="button" className="ghost project-notifications-row" onClick={() => { setOpen(false); onOpen(group.projectId) }}>
            <span className="project-notifications-row-title"><strong>{group.name}</strong><span className="sparky-notes-count">{groupCount(group)}</span></span>
            {group.alerts.map(({ id, text }) => <span key={id} className="project-notifications-row-alert">{text}</span>)}
          </button>
          {group.cleanupOffer && <ProjectCleanupCard key={group.cleanupOffer.id} projectId={group.projectId} offer={group.cleanupOffer} />}
        </li>)}
      </ul>)}
  </Notifications>
}

function Notifications({ count: total, label, open, onToggle, children }: {
  count: number
  label: string
  open: boolean
  onToggle: (open: boolean) => void
  children: ReactNode
}) {
  const id = useId()
  const anchor = `--project-notifications-${id.replace(/[^a-zA-Z0-9-]/g, '')}`
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const previousCount = useRef(total)
  const [highlight, setHighlight] = useState(false)
  const native = typeof HTMLElement.prototype.showPopover === 'function'

  useEffect(() => {
    const increased = total > previousCount.current
    previousCount.current = total
    setHighlight(increased && !open)
    if (increased && !open) {
      const timer = setTimeout(() => setHighlight(false), 1500)
      return () => clearTimeout(timer)
    }
  }, [total, open])

  useLayoutEffect(() => {
    if (!open) return
    const element = panel.current
    element?.showPopover?.()
    element?.focus()
    const outside = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node && !element?.contains(target) && !trigger.current?.contains(target)) onToggle(false)
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onToggle(false)
    }
    document.addEventListener('click', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('click', outside, true)
      document.removeEventListener('keydown', escape, true)
      if (native && element?.matches(':popover-open')) element.hidePopover()
      trigger.current?.focus()
    }
  }, [open, onToggle, native])

  return <>
    <button ref={trigger} type="button" className="ghost icon-label project-notifications-button" style={{ anchorName: anchor }}
      aria-label={total === 0 ? 'Notifications' : `${total} ${total === 1 ? 'item needs' : 'items need'} you`}
      aria-haspopup="dialog" aria-controls={id} aria-expanded={open} data-highlight={highlight || undefined} onClick={() => onToggle(!open)}>
      <Bell aria-hidden="true" />{total > 0 && <span className="sparky-notes-count">{total}</span>}
    </button>
    <section ref={panel} id={id} className="project-notifications-panel" role={open ? 'dialog' : undefined} aria-label={label}
      tabIndex={-1} popover={native ? 'manual' : undefined} hidden={!open} style={{ positionAnchor: anchor }}>
      {children}
    </section>
  </>
}
