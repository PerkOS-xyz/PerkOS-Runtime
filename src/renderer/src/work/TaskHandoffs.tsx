import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Task } from '../../../shared/contract'
import { savedReviewFile, type ReviewFileRef } from '../../../shared/folder-delivery'
import { reviewCheckLink, type ReviewCaptureRef, type ReviewCheckRef, type ReviewDiffRef } from '../../../shared/review-criterion-evidence'
import { CheckReceipt, SavedCheck, SavedDiff, SavedScreenshot } from './ReviewCriterionEvidence'
import { FolderDeliveryCopy } from './FolderDeliveryCopy'
import { DESK_HANDOFF_LIMITS, type DeskHandoffDecision, type DeskHandoffState, type DeskHandoffView, type LinkedDeskFollowUpTarget, type LinkedDeskHandoffDestination, type LinkedDeskHandoffPreview, type LinkedDeskFollowUpDestination, type LinkedDeskOfferDecisionReceipt, type LinkedDeskOfferResult } from '../../../shared/desk-handoff'

const LABELS: Record<DeskHandoffState, string> = {
  pending: 'Pending', accepted: 'Accepted', refused: 'Refused', cancelled: 'Cancelled', expired: 'Expired',
}

const DECISIONS: ReadonlyArray<readonly [DeskHandoffDecision, string]> = [
  ['accepted', 'Accept'], ['refused', 'Refuse'], ['cancelled', 'Cancel handoff'],
]

const destinationKey = ({ id, nodeId, agentId }: LinkedDeskHandoffDestination) => JSON.stringify([id, nodeId, agentId])

function LinkedOfferCheck({ projectId, taskId, offerId, computer }: { projectId: string; taskId: string; offerId: string; computer: string }) {
  const load = useCallback(() => window.perkos.tasks.linkedDeskOfferCheck(projectId, taskId, offerId), [projectId, taskId, offerId])
  return <CheckReceipt origin={computer} load={load} />
}

function LinkedOfferFile({ projectId, taskId, offerId, file }: { projectId: string; taskId: string; offerId: string; file: ReviewFileRef }) {
  const load = useCallback(() => window.perkos.tasks.linkedDeskOfferFile(projectId, taskId, offerId), [projectId, taskId, offerId])
  return <FolderDeliveryCopy taskId={taskId} runId={file.runId} file={file} load={load} />
}

function LinkedOfferDiff({ projectId, taskId, offerId, diff, computer }: {
  projectId: string; taskId: string; offerId: string; diff: ReviewDiffRef; computer: string
}) {
  const load = useCallback(() => window.perkos.tasks.linkedDeskOfferDiff(projectId, taskId, offerId), [projectId, taskId, offerId])
  return <SavedDiff projectId={projectId} taskId={taskId} diff={diff} computer={computer} linked load={load} />
}

function LinkedOfferCapture({ projectId, taskId, offerId, capture, computer }: {
  projectId: string; taskId: string; offerId: string; capture: ReviewCaptureRef; computer: string
}) {
  const load = useCallback(() => window.perkos.tasks.linkedDeskOfferCapture(projectId, taskId, offerId), [projectId, taskId, offerId])
  return <SavedScreenshot projectId={projectId} taskId={taskId} capture={capture} origin={computer} label="Saved Review screenshot" load={load} />
}

function LinkedOfferActions({ destinations, projectId, busy, prepare, decide }: {
  destinations?: LinkedDeskFollowUpDestination[]; projectId: string; busy: boolean
  prepare: (target?: LinkedDeskFollowUpTarget) => void
  decide?: (decision: 'accepted' | 'declined') => void
}) {
  const [selected, setSelected] = useState<string>()
  const here = destinations?.find(item => item.projectId === projectId)
  const target = destinations?.find(item => item.key === (selected ?? here?.key))
  const targetKey = target?.key ?? ''
  return <>
    {destinations?.length === 0 && <p className="field-hint">No Desk on this computer has a ready folder for the assigned agent.</p>}
    {destinations && destinations.length > 0 && (destinations.length > 1 || here === undefined) &&
      <label className="field">Desk for follow-up
        <select value={targetKey} disabled={busy} onChange={event => setSelected(event.currentTarget.value)}>
          <option value="">Choose a Desk on this computer</option>
          {destinations.map(item => <option key={item.key} value={item.key}>{item.name} · {item.seatName}</option>)}
        </select>
      </label>}
    <div className="dialog-actions">
      <button type="button" className="primary" disabled={busy || (destinations !== undefined && target === undefined)}
        onClick={() => prepare(target && { projectId: target.projectId, seatId: target.seatId, key: target.key })}>
        {decide === undefined ? 'Prepare follow-up' : 'Accept and prepare'}</button>
      {decide !== undefined && <>
        <button type="button" className="ghost" disabled={busy} onClick={() => decide('accepted')}>Accept proposal</button>
        <button type="button" className="ghost" disabled={busy} onClick={() => decide('declined')}>Decline proposal</button>
      </>}
    </div>
  </>
}

export function TaskHandoffs({ task }: { task: Task }) {
  const { id, projectId, status, ownerNode, ownerCounter, attempt } = task
  const viewKey = JSON.stringify([projectId, id])
  const [currentView, setView] = useState<{ key: string; value: DeskHandoffView | undefined }>()
  const view = currentView?.key === viewKey ? currentView.value : undefined
  const [error, setError] = useState<{ message: string; followUpRequest?: string }>()
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const decisionView = useRef(0)
  const requestId = useRef<string | undefined>(undefined)
  const [sender, setSender] = useState('')
  const [recipient, setRecipient] = useState('')
  const [linked, setLinked] = useState('')
  const [verified, setVerified] = useState<LinkedDeskHandoffPreview>()
  const [sentKey, setSentKey] = useState<string>()
  const [linkedResult, setLinkedResult] = useState<LinkedDeskOfferResult>()
  const [brief, setBrief] = useState('')
  const [acceptance, setAcceptance] = useState('')
  const [budget, setBudget] = useState('')
  const [outputFile, setOutputFile] = useState('')
  const [reviewCheckKey, setReviewCheckKey] = useState('')
  const [linkedCheckKey, setLinkedCheckKey] = useState('')
  const [linkedFileKey, setLinkedFileKey] = useState('')
  const reviewChecks = useMemo(() => (task.reviewCriterionEvidence ?? []).flatMap(entry => entry.links.flatMap(link => {
    if (link.artifact.kind !== 'check') return []
    const ref = { runId: entry.runId, revision: entry.revision, line: link.line, criterionHash: link.criterionHash, receipt: link.artifact.receipt }
    return [{ key: JSON.stringify(ref), ref, computer: link.checkComputer, title: `Attempt ${entry.attempt} · ${link.criterion} · ${link.label}` }]
  })), [task.reviewCriterionEvidence])
  const reviewFiles = useMemo(() => (task.folderDeliveries ?? []).flatMap(delivery => {
    if (ownerNode === undefined || delivery.copiedOn !== ownerNode) return []
    const evidence = task.folderCriterionEvidence?.find(entry => entry.runId === delivery.runId)
    return (evidence?.links ?? []).flatMap(link => {
      const file = delivery.files.find(file => file.stored && file.path === link.path && file.sha256 === link.sha256)
      if (file === undefined) return []
      const { path, size, sha256 } = file
      const ref = { runId: delivery.runId, path, size, sha256, line: link.line, criterionHash: link.criterionHash }
      return [{ key: JSON.stringify(ref), ref, title: `Attempt ${delivery.attempt} · ${path} · ${link.criterion}` }]
    })
  }), [ownerNode, task.folderDeliveries, task.folderCriterionEvidence])
  const reviewDiffs = useMemo(() => (task.reviewCriterionEvidence ?? []).flatMap(entry => entry.links.flatMap(link => {
    if (ownerNode === undefined || link.artifact.kind !== 'diff' || link.savedDiff?.computer !== ownerNode) return []
    const ref = { runId: entry.runId, revision: entry.revision, line: link.line, criterionHash: link.criterionHash,
      path: link.artifact.path, sha256: link.artifact.sha256, contentSha256: link.savedDiff.sha256, size: link.savedDiff.size }
    return [{ key: JSON.stringify(ref), ref, title: `Attempt ${entry.attempt} · diff · ${link.artifact.path} · ${link.criterion}` }]
  })), [ownerNode, task.reviewCriterionEvidence])
  const reviewCaptures = useMemo(() => (task.reviewCriterionEvidence ?? []).flatMap(entry => entry.links.flatMap(link => {
    if (ownerNode === undefined || link.artifact.kind !== 'capture' || link.captureComputer !== ownerNode) return []
    const ref = { runId: entry.runId, revision: entry.revision, line: link.line, criterionHash: link.criterionHash, sha256: link.artifact.sha256 }
    return [{ key: JSON.stringify(ref), ref, title: `Attempt ${entry.attempt} · screenshot · ${link.criterion} · ${link.label}` }]
  })), [ownerNode, task.reviewCriterionEvidence])
  const runId = attempt?.runId

  useEffect(() => {
    let alive = true
    let expiry: ReturnType<typeof setTimeout> | undefined
    let checkingOffers = true
    let checkingPreparationOrFile = true
    const refreshSafely = () => {
      alive = false
      decisionView.current += 1
      setView(current => {
        if (current?.key !== viewKey || current.value === undefined) return current
        return { key: viewKey, value: { ...current.value, linkedOffers: [], sentLinkedDecisions: [],
          linkedDecisions: current.value.linkedDecisions?.map(decision => ({
            ...decision, reviewCheckComputer: undefined, reviewFile: undefined, reviewDiff: undefined, reviewCapture: undefined, preparation: undefined,
          })) } }
      })
      setLinkedResult(undefined)
      setRefresh(count => count + 1)
    }
    if (window.perkos.tasks?.deskHandoffs === undefined) return
    const stop = window.perkos.onEvent?.(event => {
      if (event.type === 'node/reset' && checkingPreparationOrFile && event.nodeId === ownerNode) refreshSafely()
      else if (checkingOffers && (event.type === 'nodes' || event.type === 'remote' || event.type === 'projects'
        || event.type === 'bots' || event.type === 'runtimes')) refreshSafely()
    })
    void window.perkos.tasks.deskHandoffs(projectId, id).then(found => {
      if (!alive) return
      checkingOffers = Boolean(found?.linkedOffers?.length || found?.linkedDecisions?.length
        || found?.sentLinkedDecisions?.length || found?.linkedRecipients?.length || found?.watchLinkedDecisions)
      checkingPreparationOrFile = Boolean(found?.linkedOffers?.some(offer => offer.reviewFile !== undefined || offer.reviewDiff !== undefined || offer.reviewCapture !== undefined)
        || found?.linkedDecisions?.some(decision => decision.preparation !== undefined || decision.reviewFile !== undefined || decision.reviewDiff !== undefined || decision.reviewCapture !== undefined))
      setView({ key: viewKey, value: found })
      setError(previous => previous?.followUpRequest !== undefined && found?.handoffs.some(item =>
        item.requestId === previous.followUpRequest && item.followUp?.state === 'created') ? undefined : previous)
      const next = Math.min(...(found?.linkedOffers ?? []).map(item => item.expiresAt),
        ...(found?.linkedDecisions ?? []).map(item => item.preparation?.expiresAt ?? Infinity),
        ...(found?.sentLinkedDecisions ?? []).map(item => item.authorityExpiresAt ?? Infinity), ...(found?.handoffs ?? [])
        .filter(item => item.state === 'pending' || item.followUp?.state === 'ready'
          || item.followUp?.state === 'created' && item.followUp.recipientStatus === 'waiting').map(item => item.expiresAt))
      if (Number.isFinite(next)) expiry = setTimeout(refreshSafely, Math.min(2_147_483_647, Math.max(1, next - Date.now())))
    }, (failure: unknown) => {
      if (alive) setError({ message: failure instanceof Error ? failure.message : String(failure) })
    })
    return () => { alive = false; clearTimeout(expiry); stop?.() }
  }, [projectId, id, viewKey, status, ownerNode, ownerCounter, runId, refresh])

  const linkedRecipients = view?.linkedRecipients ?? []
  const held = view?.linkedOffers?.filter(record => record.expiresAt > Date.now()) ?? []
  const linkedDecisions = view?.linkedDecisions ?? []
  const sent = view?.sentLinkedDecisions?.filter(record => record.authorityExpiresAt === undefined || record.authorityExpiresAt > Date.now()) ?? []
  if (view === undefined || view.handoffs.length === 0 && linkedRecipients.length === 0 && held.length === 0 &&
    linkedDecisions.length === 0 && sent.length === 0
    && (view.senders.length === 0 || view.recipients.length === 0)) return null
  const fromSeat = view.senders.find(seat => seat.id === sender)?.id ?? view.senders[0]?.id ?? ''
  const toSeat = view.recipients.find(seat => seat.id === recipient)?.id ?? ''
  const tokenBudget = budget === '' ? undefined : Number(budget)
  const expectedFile = outputFile.trim()
  const draft = {
    brief, acceptance, ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(expectedFile === '' ? {} : { outputFile: expectedFile }),
  }
  const budgetValid = tokenBudget === undefined || Number.isSafeInteger(tokenBudget) && tokenBudget > 0 && tokenBudget <= DESK_HANDOFF_LIMITS.tokenBudget
  const reviewCheck = reviewChecks.find(item => item.key === reviewCheckKey)?.ref
  const checkUnavailable = reviewCheckKey !== '' && reviewCheck === undefined
  const linkableChecks = reviewChecks.filter(item => ownerNode !== undefined && item.computer === ownerNode)
  const linkedCheck = linkableChecks.find(item => item.key === linkedCheckKey)?.ref
  const linkedCheckUnavailable = linkedCheckKey !== '' && linkedCheck === undefined
  const linkedFile = reviewFiles.find(item => item.key === linkedFileKey)?.ref
  const linkedDiff = reviewDiffs.find(item => item.key === linkedFileKey)?.ref
  const linkedCapture = reviewCaptures.find(item => item.key === linkedFileKey)?.ref
  const linkedFileUnavailable = linkedFileKey !== '' && linkedFile === undefined && linkedDiff === undefined && linkedCapture === undefined
  const attachedItems = [...reviewFiles, ...reviewDiffs, ...reviewCaptures]
  const attachmentLabel = reviewCaptures.length > 0 ? 'Saved Review attachment'
    : reviewDiffs.length > 0 ? 'Saved file or Review diff' : 'Saved delivery file'
  const noAttachment = reviewCaptures.length > 0 ? 'No saved attachment'
    : reviewDiffs.length > 0 ? 'No saved file or diff' : 'No saved delivery file'
  const save = (action: () => Promise<unknown>, after?: () => void, followUpRequest?: string) => {
    if (saving.current) return
    saving.current = true
    setBusy(true)
    setError(undefined)
    void action().then(() => after?.(), (failure: unknown) => {
      setError({ message: failure instanceof Error ? failure.message : String(failure), ...(followUpRequest ? { followUpRequest } : {}) })
    }).finally(() => { saving.current = false; setBusy(false); setRefresh(count => count + 1) })
  }
  const recordLinkedDecision = (action: () => Promise<LinkedDeskOfferDecisionReceipt>) => save(async () => {
    const receipt = await action()
    setView(current => {
      if (current?.key !== viewKey || current.value === undefined) return current
      return { key: viewKey, value: { ...current.value, linkedOffers: current.value.linkedOffers?.filter(offer => offer.id !== receipt.id),
        linkedDecisions: [...(current.value.linkedDecisions ?? []).filter(item => item.id !== receipt.id), receipt] } }
    })
  })
  const prepareLinked = (offerId: string, target?: LinkedDeskFollowUpTarget) => recordLinkedDecision(() => target === undefined
    ? window.perkos.tasks.prepareLinkedDeskFollowUp(projectId, id, offerId)
    : window.perkos.tasks.prepareLinkedDeskFollowUp(projectId, id, offerId, target))
  const offer = () => {
    const active = view.attempt
    if (!active || !fromSeat || !toSeat || !brief.trim() || !acceptance.trim() || !budgetValid) return
    if (checkUnavailable) return
    const request = requestId.current ??= crypto.randomUUID()
    save(() => window.perkos.tasks.offerDeskHandoff(projectId, id, {
      requestId: request, runId: active.runId, fromSeat, toSeat, ...draft,
      ...(reviewCheck === undefined ? {} : { reviewCheck }),
    }), () => {
      requestId.current = undefined
      setRecipient(''); setBrief(''); setAcceptance(''); setBudget(''); setOutputFile(''); setReviewCheckKey('')
    })
  }
  const attachedCheck = (check: ReviewCheckRef) => {
    const saved = reviewCheckLink(task, check)
    if (saved === undefined) return <p>This saved check receipt is unavailable.</p>
    return <div>
      <p>Review evidence · Attempt {saved.attempt} · {saved.link.criterion} · {saved.link.label}</p>
      <SavedCheck taskId={id} projectId={projectId} check={check} origin={saved.link.checkComputer} linked={false} />
    </div>
  }
  const attachedFile = (record: { id: string; reviewFile?: ReviewFileRef; reviewDiff?: ReviewDiffRef; reviewCapture?: ReviewCaptureRef }) => {
    const capture = record.reviewCapture
    if (capture !== undefined && ownerNode !== undefined) {
      return <LinkedOfferCapture key={JSON.stringify([ownerNode, capture])} projectId={projectId} taskId={id} offerId={record.id} capture={capture} computer={ownerNode} />
    }
    const diff = record.reviewDiff
    if (diff !== undefined && ownerNode !== undefined) {
      return <LinkedOfferDiff key={JSON.stringify(diff)} projectId={projectId} taskId={id} offerId={record.id} diff={diff} computer={ownerNode} />
    }
    const file = record.reviewFile
    if (file === undefined || ownerNode === undefined || !savedReviewFile(task, file, ownerNode)) return null
    return <LinkedOfferFile key={JSON.stringify(file)} projectId={projectId} taskId={id} offerId={record.id} file={file} />
  }
  const offerFields = <>
      <label className="field">Brief<textarea value={brief} disabled={busy} maxLength={DESK_HANDOFF_LIMITS.brief} onChange={event => setBrief(event.currentTarget.value)} /></label>
      <label className="field">Acceptance criteria<textarea value={acceptance} disabled={busy} maxLength={DESK_HANDOFF_LIMITS.acceptance} onChange={event => setAcceptance(event.currentTarget.value)} /></label>
      <label className="field">Expected file <span className="field-hint">(optional, relative to the recipient’s project folder)</span>
        <input value={outputFile} disabled={busy} maxLength={DESK_HANDOFF_LIMITS.outputFile}
          onChange={event => setOutputFile(event.currentTarget.value)} /></label>
      <label className="field">Proposed token budget <span className="field-hint">(optional)</span>
        <input type="number" min="1" max={DESK_HANDOFF_LIMITS.tokenBudget} value={budget} disabled={busy} onChange={event => setBudget(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }} /></label>
  </>
  return <section className="field" aria-label="Desk handoffs">
    <h3>Desk handoffs</h3>
    {error !== undefined && <p className="error-line" role="alert">{error.message}</p>}
    {held.map(record => <details key={record.id}>
      <summary>Held Desk proposal · {record.seatId}</summary>
      <p>{record.brief}</p>
      <p>Accept when {record.acceptance}</p>
      {record.outputFile !== undefined && <p>Expected file <code>{record.outputFile}</code></p>}
      {record.tokenBudget !== undefined && <p>Proposed token budget {record.tokenBudget.toLocaleString()}</p>}
      {record.reviewCheckComputer !== undefined && <LinkedOfferCheck projectId={projectId} taskId={id}
        offerId={record.id} computer={record.reviewCheckComputer} />}
      {attachedFile(record)}
      <p>Expires {new Date(record.expiresAt).toLocaleString()}</p>
      <p className="field-hint">Preparing leaves a held task in Backlog until you start it.</p>
      <LinkedOfferActions destinations={record.followUpDestinations} projectId={projectId} busy={busy}
        prepare={target => prepareLinked(record.id, target)}
        decide={decision => recordLinkedDecision(() => window.perkos.tasks.decideLinkedDeskOffer(projectId, id, record.id, decision))} />
    </details>)}
    {linkedDecisions.map(record => <div key={record.id}>
      <p>{record.decision === 'accepted' ? 'Accepted' : 'Declined'} linked proposal · {record.seatId}
        {' · '}{new Date(record.decidedAt).toLocaleString()}
        {record.followUp && <> · Follow-up {record.followUp.taskCode ?? record.followUp.taskId} prepared in Backlog</>}</p>
      {record.followUp?.projectName && <p>Desk for follow-up · {record.followUp.projectName}</p>}
      {record.preparation && record.preparation.expiresAt > Date.now() && <>
        <p className="field-hint">Prepare before {new Date(record.preparation.expiresAt).toLocaleString()}. The task stays in Backlog until you start it.</p>
        <LinkedOfferActions destinations={record.preparation.destinations} projectId={projectId} busy={busy}
          prepare={target => prepareLinked(record.id, target)} />
      </>}
      {record.decision === 'accepted' && record.reviewCheckComputer !== undefined &&
        <LinkedOfferCheck key={JSON.stringify([record.seatId, record.reviewCheckComputer, refresh])}
          projectId={projectId} taskId={id} offerId={record.id} computer={record.reviewCheckComputer} />}
      {record.decision === 'accepted' && attachedFile(record)}
    </div>)}
    {sent.filter(record => linkedResult?.status !== 'decided' || linkedResult.id !== record.id).map(record =>
      <p key={record.id}>Recipient {record.decision === 'accepted' ? 'accepted' : 'declined'} the linked proposal for {record.seatId}.
      {' '}Last verified decision · {new Date(record.decidedAt).toLocaleString()}</p>)}
    {view.handoffs.map(record => <details key={record.requestId}>
      <summary>{record.from.name} to {record.to.name} · Attempt {record.runNumber} · {LABELS[record.state]}</summary>
      <p>{record.brief}</p>
      <p>Accept when {record.acceptance}</p>
      {record.outputFile !== undefined && <p>Expected file <code>{record.outputFile}</code></p>}
      {record.tokenBudget !== undefined && <p>Proposed token budget {record.tokenBudget.toLocaleString()}</p>}
      {record.reviewCheck !== undefined && attachedCheck(record.reviewCheck)}
      {record.followUp?.state === 'ready' && <div className="dialog-actions">
        <button type="button" className="primary" disabled={busy}
          onClick={() => save(() => window.perkos.tasks.createDeskHandoffFollowUp(projectId, id, record.requestId), undefined, record.requestId)}>Create follow-up in Backlog</button>
        <button type="button" className="ghost" disabled={busy}
          onClick={() => save(() => window.perkos.tasks.decideDeskHandoff(projectId, id, record.requestId, 'cancelled'))}>Revoke follow-up</button>
      </div>}
      {record.followUp?.state === 'created' && <p>Follow-up task {record.followUp.taskCode ?? record.followUp.taskId}</p>}
      {record.recipientReceipt && <p>{record.to.agentName} {record.recipientReceipt.decision === 'acknowledged' ? 'acknowledged' : 'declined'}
        {' this handoff · '}{new Date(record.recipientReceipt.at).toLocaleString()}</p>}
      {record.followUp?.state === 'created' && record.followUp.recipientStatus && <div className="dialog-actions">
        {record.followUp.canAskRecipient ? <button type="button" className="primary" disabled={busy}
          onClick={() => save(() => window.perkos.tasks.askDeskHandoffRecipient(projectId, id, record.requestId))}>Ask recipient in chat</button>
          : <span>{record.followUp.recipientStatus === 'waiting' ? 'Waiting for ' + record.to.agentName + ' to respond.' : 'Recipient response unavailable.'}</span>}
        <button type="button" className="ghost" disabled={busy} onClick={() => setRefresh(count => count + 1)}>Refresh handoffs</button>
      </div>}
      {record.followUp?.state === 'unavailable' && <p className="field-hint">Follow-up unavailable for this handoff.</p>}
      {record.state === 'pending' && <div className="dialog-actions">
        {DECISIONS.map(([decision, label]) => <button key={decision} type="button" className={decision === 'accepted' ? 'primary' : 'ghost'}
          disabled={busy} onClick={() => save(() => window.perkos.tasks.decideDeskHandoff(projectId, id, record.requestId, decision))}>{label}</button>)}
      </div>}
    </details>)}
    {view.attempt !== undefined && linkedRecipients.length > 0 && <details>
      <summary>Verify a linked Desk recipient</summary>
      <label className="field">Linked seat<select value={linked} disabled={busy} onChange={event => {
        setLinked(event.currentTarget.value); setVerified(undefined); setLinkedResult(undefined)
      }}>
        <option value="">Choose a linked seat</option>
        {linkedRecipients.map(seat => <option key={destinationKey(seat)} value={destinationKey(seat)}>
          {seat.name} · {seat.agentName} · {seat.nodeName}
        </option>)}
      </select></label>
      <button type="button" className="ghost" disabled={busy || !linkedRecipients.some(seat => destinationKey(seat) === linked)}
        onClick={() => {
          setVerified(undefined)
          setLinkedResult(undefined)
          const target = linkedRecipients.find(seat => destinationKey(seat) === linked)
          if (target && runId) save(async () => {
            setVerified(await window.perkos.tasks.previewLinkedDeskHandoff(projectId, id, runId, target.nodeId, target.id, target.agentId))
          })
        }}>Check linked seat</button>
      {verified && verified.runId === runId && destinationKey(verified.destination) === linked
        && linkedRecipients.some(seat => destinationKey(seat) === linked)
        && <>
          <p role="status">Seat and permissions verified on {verified.destination.nodeName} for this attempt.</p>
          <button type="button" className="ghost" disabled={busy} onClick={() => {
            setLinkedResult(undefined)
            const checked = decisionView.current
            save(async () => {
              const target = verified.destination
              const result = await window.perkos.tasks.getLinkedDeskOfferResult(projectId, id, verified.runId,
                target.nodeId, target.id, target.agentId, verified.key, verified.offerId)
              if (decisionView.current === checked) setLinkedResult(result)
            })
          }}>Check linked decision</button>
          {linkedResult && linkedResult.id === verified.offerId && <p role="status">{linkedResult.status === 'decided'
            ? linkedResult.receipt.decision === 'accepted' ? 'Recipient accepted the proposal.' : 'Recipient declined the proposal.'
            : linkedResult.status === 'pending' ? 'Waiting for the recipient’s decision.' : 'No proposal is available for this attempt and seat.'}</p>}
          {sentKey === verified.key && sentKey !== undefined ? <p role="status">Held proposal received.</p> : <>
            {offerFields}
            {(linkableChecks.length > 0 || linkedCheckKey !== '') && <label className="field">Saved Review check
              <select value={linkedCheckKey} disabled={busy} onChange={event => setLinkedCheckKey(event.currentTarget.value)}>
                <option value="">No Review evidence</option>
                {linkedCheckUnavailable && <option value={linkedCheckKey}>Saved check unavailable</option>}
                {linkableChecks.map(item => <option key={item.key} value={item.key}>{item.title}</option>)}
              </select>
            </label>}
            {linkedCheck !== undefined && verified.supportsReviewCheck !== true &&
              <p className="field-hint">Update Runtime on the linked computer to include a saved Review check.</p>}
            {(attachedItems.length > 0 || linkedFileKey !== '') && <label className="field">
              {attachmentLabel}
              <select value={linkedFileKey} disabled={busy} onChange={event => setLinkedFileKey(event.currentTarget.value)}>
                <option value="">{noAttachment}</option>
                {linkedFileUnavailable && <option value={linkedFileKey}>Saved evidence unavailable</option>}
                {attachedItems.map(item => <option key={item.key} value={item.key}>{item.title}</option>)}
              </select>
            </label>}
            {linkedFile !== undefined && verified.supportsReviewFile !== true &&
              <p className="field-hint">Update Runtime on the linked computer to include a saved delivery file.</p>}
            {linkedDiff !== undefined && verified.supportsReviewDiff !== true &&
              <p className="field-hint">Update Runtime on the linked computer to include a saved Review diff.</p>}
            {linkedCapture !== undefined && verified.supportsReviewCapture !== true &&
              <p className="field-hint">Update Runtime on the linked computer to include a saved Review screenshot.</p>}
            {expectedFile !== '' && verified.supportsOutputFile !== true &&
              <p className="field-hint">Update Runtime on the linked computer to include an expected file.</p>}
            <button type="button" className="primary" disabled={busy || !brief.trim() || !acceptance.trim() || !budgetValid
              || linkedCheckUnavailable || (linkedCheck !== undefined && verified.supportsReviewCheck !== true)
              || linkedFileUnavailable || (linkedFile !== undefined && verified.supportsReviewFile !== true)
              || (linkedDiff !== undefined && verified.supportsReviewDiff !== true)
              || (linkedCapture !== undefined && verified.supportsReviewCapture !== true)
              || (expectedFile !== '' && verified.supportsOutputFile !== true)}
              onClick={() => save(async () => {
                const target = verified.destination
                await window.perkos.tasks.sendLinkedDeskOffer(projectId, id, verified.runId, target.nodeId, target.id, target.agentId,
                  verified.key, { ...draft, ...(linkedCheck === undefined ? {} : { reviewCheck: linkedCheck }),
                    ...(linkedFile === undefined ? {} : { reviewFile: linkedFile }),
                    ...(linkedDiff === undefined ? {} : { reviewDiff: linkedDiff }),
                    ...(linkedCapture === undefined ? {} : { reviewCapture: linkedCapture }) })
                setSentKey(verified.key)
                setLinkedResult(undefined)
              })}>Send held proposal</button>
          </>}
        </>}
    </details>}
    {view.attempt !== undefined && view.senders.length > 0 && view.recipients.length > 0 && <details>
      <summary>Offer a handoff for attempt {view.attempt.runNumber}</summary>
      <label className="field">From<select value={fromSeat} disabled={busy} onChange={event => setSender(event.currentTarget.value)}>
        {view.senders.map(seat => <option key={seat.id} value={seat.id}>{seat.name} · {seat.agentName}</option>)}
      </select></label>
      <label className="field">To<select value={toSeat} disabled={busy} onChange={event => setRecipient(event.currentTarget.value)}>
        <option value="">Choose the recipient</option>
        {view.recipients.map(seat => <option key={seat.id} value={seat.id}>{seat.name} · {seat.agentName}</option>)}
      </select></label>
      {offerFields}
      {(reviewChecks.length > 0 || reviewCheckKey !== '') && <label className="field">Saved Review check
        <select value={reviewCheckKey} disabled={busy} onChange={event => setReviewCheckKey(event.currentTarget.value)}>
          <option value="">No Review evidence</option>
          {checkUnavailable && <option value={reviewCheckKey}>Saved check unavailable</option>}
          {reviewChecks.map(item => <option key={item.key} value={item.key}>{item.title}</option>)}
        </select>
      </label>}
      <p className="field-hint">The offer expires after 30 minutes. Accepting records your decision for this attempt.</p>
      <button type="button" className="primary" disabled={busy || !fromSeat || !toSeat || !brief.trim() || !acceptance.trim() || !budgetValid
        || checkUnavailable} onClick={offer}>Offer handoff</button>
    </details>}
  </section>
}
