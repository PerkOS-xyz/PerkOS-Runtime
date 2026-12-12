// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import QRCode from 'qrcode'
import { expect, it, vi } from 'vitest'
import { buildApi } from '../src/shared/client'
import { DevicesSection } from '../src/renderer/src/settings/DevicesSection'
import { LINK_ACTIONS } from '../src/shared/contract'

vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async () => 'data:image/png;base64,qr') } }))

it('shows the lending request and pre-fills the window’s grant review with its limits', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const limits = { until: Date.now() + 3_600_000, taskLimit: 2, tokenBudget: 1000, minuteBudget: 10, concurrent: 1,
    maxBundleBytes: 1000, maxPatchBytes: 2000, maxTaskMinutes: 5 }
  const terms = { outputOwner: 'borrower', deletionPromise: 'Delete the workspace.' }
  const request = { deviceId: 'borrower', borrower: 'Ana', network: 'Same network', purpose: 'Update two pages', projectName: 'Docs',
    expectedTasks: 2, limits, offer: { seatId: 'guest-seat', agent: { name: 'Guest coder', role: 'Builder' },
      modelRoute: 'builtin/local', routeClass: 'local', packLabels: ['Shared checklist'], terms, limits } }
  const status = { enabled: false, port: 3170, urls: [], devices: [], lendingRequests: [request],
    lendingExecutionUnavailable: 'Lending execution is not supported on this system yet.' }
  const call = vi.fn(async method => method === 'remote.status' ? status : method === 'remote.linkRequests' ? [] : undefined)
  window.perkos = buildApi(call, () => () => {})
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<DevicesSection />))
    const requests = container.querySelector('[aria-label="Lending requests"]')
    expect(requests.textContent).toContain('Ana requests Guest coder for Docs')
    expect(container.textContent).toContain(status.lendingExecutionUnavailable)
    expect(requests.textContent).toContain('Update two pages')
    await act(async () => requests.querySelector('button').click())
    const form = container.querySelector('[aria-label="Issue a lending grant"]')
    expect(form.elements.modelRoute.readOnly).toBe(true)
    expect(form.elements.modelRoute.value).toBe('builtin/local · Local')
    expect(form.textContent).toContain('Shared checklist')
    expect(form.elements.taskLimit.value).toBe('2')
    form.elements.taskLimit.value = '1'
    expect(form.elements.cpus.required).toBe(true)
    expect(form.elements.memoryMiB.required).toBe(true)
    expect(form.elements.diskMiB.required).toBe(true)
    form.elements.cpus.value = '2'
    form.elements.memoryMiB.value = '512'
    form.elements.diskMiB.value = '256'
    await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(call).toHaveBeenCalledWith('lend.grant', 'borrower', expect.objectContaining({
      seat: { id: 'guest-seat', modelRoute: 'builtin/local' }, terms, limits: expect.objectContaining({ taskLimit: 1 }),
      sandbox: { cpus: 2, memoryMiB: 512, diskMiB: 256 },
    }))
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('shows receipt-backed and metered usage and verifies the local grant end in the audit', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const endedAt = Date.now()
  const grant = { id: 'grant', holder: 'A'.repeat(43), issuer: 'B'.repeat(43), seat: { id: 'agent', modelRoute: 'local' },
    limits: { until: endedAt + 60_000, taskLimit: 2, tokenBudget: 100, minuteBudget: 10 } }
  const usage = { tasks: 1, tokens: 12, minutes: 1.75 }
  const status = { enabled: false, port: 3170, urls: [], devices: [],
    lendingGrants: [{ grant, direction: 'borrowed', peerName: 'Lender', usage, endedAt }] }
  const audit = { grant, journal: { entries: [] }, receiptHashes: [], summary: {
    direction: 'borrowed', acceptedTasks: 1, signedReceipts: 2, countersignedReceipts: 1, claimsWithoutReceipt: 1,
    receiptUsage: { tokens: 9, minutes: 1.5 }, meteredUsage: usage, reconciliation: 'difference',
    access: { state: 'grant-ended', at: endedAt, journalSigned: true },
  } }
  const comparison = { state: 'pending', matchedReceipts: 1, pendingClaims: 1, divergentClaims: 0,
    observedUsage: { tasks: 1, tokens: 9, minutes: 1.5 } }
  const reconcile = vi.fn().mockResolvedValueOnce(comparison).mockResolvedValueOnce({
    state: 'no-activity', matchedReceipts: 0, pendingClaims: 0, divergentClaims: 0,
    observedUsage: { tasks: 0, tokens: 0, minutes: 0 }, agreedGrantEndAt: endedAt,
  })
  const call = vi.fn(async method => method === 'remote.status' ? status : method === 'remote.lendingAudit' ? audit
    : method === 'remote.reconcileLendingAudit' ? reconcile() : method === 'remote.linkRequests' ? [] : undefined)
  window.perkos = buildApi(call, () => () => {})
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<DevicesSection />))
    const trail = [...container.querySelectorAll('details')].find(details => details.querySelector('summary').textContent === 'Lending audit trail')
    await act(async () => {
      trail.open = true
      trail.dispatchEvent(new Event('toggle'))
    })
    expect(call).toHaveBeenCalledWith('remote.lendingAudit', grant.id)
    const summary = container.querySelector('[aria-label="Lending reconciliation"]')
    expect(summary.textContent).toContain('Receipts with both signatures1 / 2')
    expect(summary.textContent).toContain('Signed receipt usage9 tokens')
    expect(summary.textContent).toContain('Metered usage1 accepted tasks · 12 tokens')
    expect(summary.textContent).toContain('Usage differs from signed receipts')
    expect(summary.textContent).toContain('Signed in this journal')
    expect(summary.textContent).toContain('may still be awaiting the granting computer’s acknowledgment')
    const compare = [...trail.querySelectorAll('button')].find(button => button.textContent === 'Compare audit file')
    await act(async () => compare.click())
    expect(call).toHaveBeenCalledWith('remote.reconcileLendingAudit', grant.id)
    const compared = trail.querySelector('[aria-label="Lending audit comparison"]')
    expect(compared.textContent).toContain('More signed evidence is needed.')
    expect(compared.textContent).toContain('Pending claims1')
    expect(compared.textContent).toContain('Agreed usage1 accepted tasks · 9 tokens')
    expect(compared.textContent).toContain('These copies do not verify that both computers recorded revocation.')
    await act(async () => compare.click())
    const confirmed = trail.querySelector('[aria-label="Lending audit comparison"]')
    expect(confirmed.textContent).toContain('Neither copy has receipt activity.')
    expect(confirmed.textContent).toContain('Both copies verify the grant revocation effective')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('estimates operating costs only for reconciled signed usage and resets on every comparison', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const grant = { id: 'grant', holder: 'A'.repeat(43), issuer: 'B'.repeat(43), seat: { id: 'agent', modelRoute: 'local' },
    limits: { until: Date.now() + 60_000, taskLimit: 3, tokenBudget: 1_000_000, minuteBudget: 10 } }
  const usage = { tasks: 2, tokens: 500_000, minutes: 2.5 }
  const status = { enabled: false, port: 3170, urls: [], devices: [],
    lendingGrants: [{ grant, direction: 'borrowed', peerName: 'Lender', usage }] }
  const agreed = { state: 'matched', metering: 'agreed', matchedReceipts: 2, pendingClaims: 0, divergentClaims: 0, observedUsage: usage }
  let finishComparison
  const waiting = new Promise(resolve => { finishComparison = resolve })
  const reconcile = vi.fn().mockResolvedValueOnce(agreed).mockReturnValueOnce(waiting)
    .mockResolvedValueOnce({ ...agreed, metering: 'different' })
    .mockResolvedValueOnce({ ...agreed, metering: 'unverified' })
    .mockResolvedValueOnce({ ...agreed, metering: undefined })
    .mockResolvedValueOnce({ ...agreed, observedUsage: { ...usage, tasks: 0 } })
    .mockResolvedValueOnce({ ...agreed, matchedReceipts: 0, matchedRevocations: 1, observedUsage: { tasks: 0, tokens: 7, minutes: 0.02 } })
    .mockResolvedValueOnce({ ...agreed, matchedRevocations: 1, metering: 'different' })
  const call = vi.fn(async method => method === 'remote.status' ? status : method === 'remote.reconcileLendingAudit' ? reconcile()
    : method === 'remote.linkRequests' ? [] : undefined)
  window.perkos = buildApi(call, () => () => {})
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<DevicesSection />))
    const trail = [...container.querySelectorAll('details')].find(details => details.querySelector('summary').textContent === 'Lending audit trail')
    await act(async () => { trail.open = true })
    const button = [...trail.querySelectorAll('button')].find(each => each.textContent === 'Compare audit file')
    const compare = () => act(async () => button.click())
    const panel = () => trail.querySelector('[aria-label="Lending audit comparison"]')
    const inputs = () => [...panel().querySelectorAll('fieldset input')]
    const enter = (input, value) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await compare()
    expect(call).toHaveBeenCalledWith('remote.reconcileLendingAudit', grant.id)
    expect(panel().textContent).toContain('The receipts in both copies agree.')
    expect(inputs().map(input => input.value)).toEqual(['', '', '', ''])
    expect(panel().textContent).not.toContain('Total estimated cost')

    const [currency, tokens, minutes, other] = inputs()
    await enter(currency, 'USD')
    await enter(tokens, '4')
    await enter(minutes, '4')
    expect(panel().textContent).toContain('Total estimated costUSD 12.00')
    await enter(other, '3')
    expect(panel().textContent).toContain('Total estimated costUSD 15.00')
    expect(panel().textContent).toContain('Estimated cost per accepted deliveryUSD 7.50')
    await enter(other, '-3')
    expect(panel().textContent).toContain('Enter a supported currency code and nonnegative amounts')
    expect(panel().textContent).not.toContain('USD 15.00')
    await enter(other, '3')

    await compare()
    expect(panel()).toBeNull()
    await act(async () => finishComparison(agreed))
    expect(inputs().map(input => input.value)).toEqual(['', '', '', ''])
    expect(panel().textContent).not.toContain('USD 15.00')

    await compare()
    expect(inputs()).toEqual([])
    expect(panel().textContent).toContain('The receipts in both copies agree.')
    expect(panel().textContent).toContain('The signed meters and receipt totals disagree.')
    await compare()
    expect(inputs()).toEqual([])
    expect(panel().textContent).toContain('The signed metered totals could not be verified.')
    await compare()
    expect(inputs()).toEqual([])
    expect(panel().textContent).toContain('Cost estimate unavailable.')

    await compare()
    const [nextCurrency, nextTokens, nextMinutes] = inputs()
    await enter(nextCurrency, 'USD')
    await enter(nextTokens, '4')
    await enter(nextMinutes, '4')
    expect(panel().textContent).toContain('Total estimated costUSD 12.00')
    expect(panel().textContent).not.toContain('Estimated cost per accepted delivery')

    await compare()
    expect(panel().textContent).toContain('Revoked attempts with agreed usage1')
    expect(inputs()).toHaveLength(4)
    const [revokedCurrency, revokedTokens, revokedMinutes, revokedOther] = inputs()
    await enter(revokedCurrency, 'USD')
    await enter(revokedTokens, '1000')
    await enter(revokedMinutes, '0')
    await enter(revokedOther, '0.25')
    expect(panel().textContent).toContain('Total estimated costUSD 0.26')
    expect(panel().textContent).not.toContain('Estimated cost per accepted delivery')

    await compare()
    expect(inputs()).toEqual([])
    expect(panel().textContent).toContain('The signed meters and receipt totals disagree.')
    expect(panel().textContent).not.toContain('Total estimated cost')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('puts the computer fingerprint in the HTTPS pairing QR and shows a new device at Only look', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const fingerprint = '56E9-D81A-390B-05D2'
  const address = 'https://studio.local:3171'
  const setScope = vi.fn()
  const status = { enabled: true, reach: 'network', port: 3170, urls: [address], fingerprint, devices: [] }
  const pair = vi.fn(async () => ({ ...status, pairing: { code: '042917', expiresAt: Date.now() + 60_000 } }))
  const listeners = new Set()
  window.perkos = {
    remote: { status: async () => status, pair, setScope },
    onEvent: listen => { listeners.add(listen); return () => listeners.delete(listen) },
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<DevicesSection />))
    await act(async () => container.querySelector('.devices-pair').click())
    expect(QRCode.toDataURL).toHaveBeenLastCalledWith(
      address + '/?pair=042917&fingerprint=' + fingerprint, expect.any(Object))
    expect(container.querySelector('.devices-code img')).not.toBeNull()
    expect(container.textContent).toContain('Listening on port 3171.')
    const phone = { id: 'phone', name: 'Phone', pairedAt: Date.now(), online: true, scope: 'view' }
    await act(async () => {
      for (const listen of listeners) listen({ type: 'remote', remote: { ...status, devices: [phone] } })
    })
    const scope = container.querySelector('[aria-label="What Phone may do"]')
    expect(scope.querySelector('[aria-checked="true"]').textContent).toBe('Only look')
    expect(setScope).not.toHaveBeenCalled()
    setScope.mockResolvedValue({ ...status, devices: [{ ...phone, scope: 'act' }] })
    await act(async () => [...scope.querySelectorAll('button')].find(button => button.textContent === 'Look and act').click())
    expect(setScope).toHaveBeenCalledExactlyOnceWith('phone', 'act')
    expect(scope.querySelector('[aria-checked="true"]').textContent).toBe('Look and act')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('labels every request fact and asks for six digits before approving', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const requestedAt = new Date(2026, 10, 21, 10).getTime()
  const permission = { agents: ['agent'], projects: ['project'], may: ['assign tasks'], taskLimit: 10, until: new Date(2026, 10, 27).getTime() }
  const request = { id: 'laptop', name: 'Workshop Mac', system: 'macOS', version: '0.1.1236',
    address: '100.92.18.42', network: 'Private overlay network', requestedAt, fingerprint: '56E9-D81A-390B-05D2', permission, permissionSource: 'invitation' }
  const approveLink = vi.fn().mockRejectedValue(new Error('The check number did not match. The request was denied.'))
  const denyLink = vi.fn().mockResolvedValue(true)
  let emit
  window.perkos = {
    remote: { status: async () => ({ enabled: false, urls: [], devices: [] }), linkRequests: async () => [request], approveLink, denyLink },
    onEvent: listen => { emit = listen; return () => {} },
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<DevicesSection />))
    const card = container.querySelector('.link-request')
    const facts = [...card.querySelectorAll('dt')].map(label => [label.textContent, label.nextElementSibling.textContent])
    expect(facts).toEqual([
      ['Name (said by that computer)', 'Workshop Mac'],
      ['System (said by that computer)', 'macOS'],
      ['App version (said by that computer)', '0.1.1236'],
      ['Connection address (seen by this computer)', '100.92.18.42 · Private overlay network'],
      ['Asked at (this computer’s clock)', new Date(requestedAt).toLocaleString()],
      ['Fingerprint (from the key exchange)', request.fingerprint],
      ['Permission (from the invitation)', expect.stringMatching(/1 agent, 1 project, may assign tasks, until .+ or 10 tasks/)],
    ])
    const approve = card.querySelector('[type="submit"]')
    expect(approve.disabled).toBe(true)
    await act(async () => card.querySelector('[type="button"]').click())
    expect(denyLink).toHaveBeenCalledWith(request.id)
    await act(async () => emit({ type: 'link/requests', count: 1 }))
    const input = card.querySelector('input')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '123 456')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => approve.click())
    expect(approveLink).toHaveBeenCalledWith(request.id, '123456')
    expect(container.querySelector('[role="status"]').textContent).toContain('The request was denied.')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('edits and ends a linked computer’s written permission', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const permission = { agents: 'all', projects: 'all', may: [...LINK_ACTIONS], givenAt: 1, givenBy: 'Ana', completed: 0 }
  const device = { id: 'studio', name: 'Studio', computer: true, permission, pairedAt: 1, online: true, fingerprint: '56E9-D81A-390B-05D2', invitationId: 'invite-123', lastSeenAt: Date.now() }
  const status = { enabled: false, urls: [], devices: [device] }
  const result = value => ({ ...status, devices: [{ ...device, permission: { ...permission, ...value } }] })
  const save = vi.fn(async (_id, draft) => result(draft))
  const end = vi.fn(async () => result({ endedAt: Date.now() }))
  window.perkos = {
    remote: { status: async () => status, setLinkPermission: save, endLinkPermission: end },
    bots: { list: async () => [{ id: 'cook', name: 'Cook' }] },
    projects: { list: async () => [{ id: 'menu', name: 'Menu' }] },
    onEvent: () => () => {},
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const button = name => [...container.querySelectorAll('button')].find(each => each.textContent === name)
  const check = label => [...container.querySelectorAll('label')].find(each => each.textContent.trim() === label).querySelector('input')
  try {
    await act(async () => { root.render(<DevicesSection />) })
    expect(container.textContent).toContain('All agents, all projects, may do everything')
    expect(container.textContent).toContain('Fingerprint 56E9-D81A-390B-05D2')
    expect(container.textContent).toContain('Linked ' + new Date(device.pairedAt).toLocaleString() + ' · Invitation invite-123')
    expect(container.textContent).toContain('Last seen just now')
    await act(async () => { button('Change permission').click() })
    await act(async () => { check('All agents').click() })
    await act(async () => { check('Cook').click() })
    await act(async () => { check('All projects').click() })
    await act(async () => { check('Menu').click() })
    await act(async () => { check('approve and merge').click() })
    await act(async () => { button('Save').click() })
    expect(save).toHaveBeenCalledWith('studio', expect.objectContaining({
      agents: ['cook'], projects: ['menu'], may: LINK_ACTIONS.filter(action => action !== 'approve and merge'),
    }))
    expect(container.textContent).toContain('1 agent, 1 project')
    await act(async () => { button('End link').click() })
    expect(end).toHaveBeenCalledWith('studio')
    expect(container.querySelector('[role="status"]').textContent).toContain('permission ended on')
    expect(button('End link').disabled).toBe(true)
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('lists the plain port and shows pending, retry, and late completion on the encrypted port', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const devices = [
    { id: 'studio', name: 'Studio', computer: true, encrypted: false, pairedAt: 1, online: true },
    { id: 'mini', name: 'Mini', computer: true, encrypted: true, pairedAt: 1, online: true },
  ]
  const status = { enabled: false, urls: [], devices }
  const withRenewal = renewal => ({ ...status, devices: [devices[0], { ...devices[1], renewal }] })
  const renewal = vi.fn(async () => withRenewal('pending'))
  const listeners = new Set()
  window.perkos = {
    remote: { status: async () => status, renewLink: renewal },
    onEvent: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<DevicesSection />))
    const [plain, secure] = container.querySelectorAll('.devices-list > li')
    expect(plain.textContent).toContain('Still using the plain port. Update Studio to connect securely.')
    const renewButton = row => [...row.querySelectorAll('button')].find(button => button.textContent === 'Renew this link')
    expect(renewButton(plain).disabled).toBe(true)
    expect(secure.textContent).toContain('Encrypted connection')
    await act(async () => renewButton(secure).click())
    expect(renewal).toHaveBeenCalledExactlyOnceWith('mini', false)
    expect(secure.querySelector('[role="status"]').textContent).toContain('Renewal pending.')
    const retry = [...secure.querySelectorAll('button')].find(button => button.textContent === 'Retry renewal')
    await act(async () => retry.click())
    expect(renewal).toHaveBeenLastCalledWith('mini', true)
    await act(async () => {
      for (const listener of listeners) listener({ type: 'remote', remote: withRenewal('renewed') })
    })
    expect(secure.querySelector('[role="status"]').textContent).toBe('Link renewed.')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('saves Coordinate (no approvals) for a paired device', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const status = { enabled: false, urls: [], devices: [{ id: 'helper', name: 'Helper', scope: 'act', pairedAt: 1, online: false }] }
  const setScope = vi.fn(async (id, scope) => ({ ...status, devices: [{ ...status.devices[0], scope }] }))
  window.perkos = { remote: { status: async () => status, setScope }, onEvent: () => () => {} }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => { root.render(<DevicesSection />) })
    const choice = [...container.querySelectorAll('[role="radio"]')].find(button => button.textContent === 'Coordinate (no approvals)')
    expect(choice.getAttribute('aria-checked')).toBe('false')
    await act(async () => { choice.click() })
    expect(setScope).toHaveBeenCalledExactlyOnceWith('helper', 'coordinate')
    expect(choice.getAttribute('aria-checked')).toBe('true')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('shows project deletion permission only for coordinators and saves both switch values', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const devices = [
    { id: 'helper', name: 'Helper', scope: 'coordinate' },
    { id: 'planner', name: 'Planner', scope: 'coordinate', removeProjects: true },
    { id: 'phone', name: 'Phone', scope: 'act' },
    { id: 'viewer', name: 'Viewer', scope: 'view' },
    { id: 'studio', name: 'Studio', computer: true },
  ].map(device => ({ pairedAt: 1, online: false, ...device }))
  let status = { enabled: false, urls: [], devices }
  const setRemoveProjects = vi.fn(async (id, on) => {
    status = { ...status, devices: status.devices.map(device => device.id === id ? { ...device, removeProjects: on } : device) }
    return status
  })
  window.perkos = { remote: { status: async () => status, setRemoveProjects }, onEvent: () => () => {} }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<DevicesSection />))
    const switches = [...container.querySelectorAll('[role="switch"][aria-label="May delete projects"]')]
    expect(switches.map(button => button.closest('li').querySelector('b').textContent)).toEqual(['Helper', 'Planner'])
    const [helper, planner] = switches
    expect(helper.getAttribute('aria-checked')).toBe('false')
    expect(planner.getAttribute('aria-checked')).toBe('true')
    await act(async () => helper.click())
    expect(setRemoveProjects).toHaveBeenNthCalledWith(1, 'helper', true)
    expect(helper.getAttribute('aria-checked')).toBe('true')
    await act(async () => planner.click())
    expect(setRemoveProjects).toHaveBeenNthCalledWith(2, 'planner', false)
    expect(helper.getAttribute('aria-checked')).toBe('true')
    expect(planner.getAttribute('aria-checked')).toBe('false')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('shows task work permission only for coordinators and saves both switch values', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const devices = [
    { id: 'helper', name: 'Helper', scope: 'coordinate', mcp: true },
    { id: 'phone', name: 'Phone', scope: 'act' },
    { id: 'viewer', name: 'Viewer', scope: 'view' },
    { id: 'studio', name: 'Studio', computer: true },
  ].map(device => ({ pairedAt: 1, online: false, ...device }))
  const status = { enabled: false, urls: [], devices }
  const setBuildTasks = vi.fn(async (id, on) => ({
    ...status,
    devices: devices.map(device => device.id === id && on ? { ...device, buildTasks: true } : device),
  }))
  window.perkos = { remote: { status: async () => status, setBuildTasks }, onEvent: () => () => {} }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<DevicesSection />))
    const switches = [...container.querySelectorAll('[role="switch"][aria-label="May work on tasks"]')]
    expect(switches.map(button => button.closest('li').querySelector('b').textContent)).toEqual(['Helper'])
    const [permission] = switches
    expect(permission.getAttribute('aria-checked')).toBe('false')
    await act(async () => permission.click())
    expect(setBuildTasks).toHaveBeenNthCalledWith(1, 'helper', true)
    expect(permission.getAttribute('aria-checked')).toBe('true')
    await act(async () => permission.click())
    expect(setBuildTasks).toHaveBeenNthCalledWith(2, 'helper', false)
    expect(permission.getAttribute('aria-checked')).toBe('false')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it.each([
  ['May link computers and choose the router', 'linkRouter', 'setLinkRouter'],
  ['May update computers', 'updateComputers', 'setUpdateComputers'],
])('shows %s only for coordinators and saves it for the selected device', async (label, permission, setter) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const devices = [
    { id: 'helper', name: 'Helper', scope: 'coordinate' },
    { id: 'planner', name: 'Planner', scope: 'coordinate', [permission]: true },
    { id: 'phone', name: 'Phone', scope: 'act' },
    { id: 'viewer', name: 'Viewer', scope: 'view' },
    { id: 'studio', name: 'Studio', computer: true },
    { id: 'invited', name: 'Invited coordinator', scope: 'coordinate', invitedAgent: true },
    { id: 'observer', name: 'Invited observer', scope: 'view', invitedAgent: true },
  ].map(device => ({ pairedAt: 1, online: false, ...device }))
  let status = { enabled: false, urls: [], devices }
  const setPermission = vi.fn(async (id, on) => {
    status = { ...status, devices: status.devices.map(device => device.id === id ? { ...device, [permission]: on } : device) }
    return status
  })
  window.perkos = { remote: { status: async () => status, [setter]: setPermission }, onEvent: () => () => {} }
  window.runtimeAgentConnection = { list: async () => [{ id: 'invited', name: 'Invited coordinator', permission: 'coordinate' }] }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(<DevicesSection />))
    const switches = [...container.querySelectorAll(`[role="switch"][aria-label="${label}"]`)]
    const names = permission === 'updateComputers' ? ['Helper', 'Planner', 'Invited coordinator'] : ['Helper', 'Planner']
    expect(switches.map(button => button.closest('li').querySelector('b').textContent)).toEqual(names)
    const agents = container.querySelector('[aria-label="May create and edit agents"]')
    expect(agents.closest('.devices-agents').contains(switches[0])).toBe(true)
    expect(agents.compareDocumentPosition(switches[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const [helper, planner, invited] = switches
    expect(helper.getAttribute('aria-checked')).toBe('false')
    expect(planner.getAttribute('aria-checked')).toBe('true')
    await act(async () => helper.click())
    expect(setPermission).toHaveBeenNthCalledWith(1, 'helper', true)
    expect(helper.getAttribute('aria-checked')).toBe('true')
    expect(planner.getAttribute('aria-checked')).toBe('true')
    await act(async () => planner.click())
    expect(setPermission).toHaveBeenNthCalledWith(2, 'planner', false)
    expect(helper.getAttribute('aria-checked')).toBe('true')
    expect(planner.getAttribute('aria-checked')).toBe('false')
    if (invited) {
      expect(invited.getAttribute('aria-checked')).toBe('false')
      await act(async () => invited.click())
      expect(setPermission).toHaveBeenNthCalledWith(3, 'invited', true)
      expect(invited.getAttribute('aria-checked')).toBe('true')
    }
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    delete window.runtimeAgentConnection
    vi.unstubAllGlobals()
  }
})

it('defaults reachability to the network and saves Only this computer', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const fingerprint = '07C5-A6F2-D320-1B4F'
  const status = { enabled: false, fingerprint, urls: [], devices: [] }
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  const setReach = vi.fn(async reach => ({ ...status, reach }))
  const call = vi.fn(async (method, reach) => method === 'remote.status' ? status : method === 'remote.linkRequests' ? [] : method === 'remote.currentInvitation' ? undefined : setReach(reach))
  window.perkos = buildApi(call, () => () => {})
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => { root.render(<DevicesSection />) })
    expect(container.textContent).toContain(`This computer's fingerprint ${fingerprint}`)
    await act(async () => { container.querySelector('button[aria-label="Copy fingerprint"]').click() })
    expect(writeText).toHaveBeenCalledExactlyOnceWith(fingerprint)
    const select = container.querySelector('button[aria-label="Who can reach it"]')
    expect(select.textContent).toBe('This computer and your network')
    await act(async () => { select.click() })
    await act(async () => { [...container.querySelectorAll('[role="option"]')].find(option => option.textContent === 'Only this computer').click() })
    expect(setReach).toHaveBeenCalledExactlyOnceWith('local')
    expect(select.textContent).toBe('Only this computer')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it.each(['labeled', 'older', 'local'])('shows addresses for %s status', async kind => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const local = kind === 'local'
  const urls = local ? ['http://127.0.0.1:3170'] : ['http://100.111.238.93:3170', 'http://192.168.10.81:3170']
  const networks = [
    { label: 'Wi-Fi', url: urls[1] },
    { label: 'Tailscale', url: urls[0] },
  ]
  const status = { enabled: true, port: 3170, urls, devices: [],
    ...(kind === 'labeled' ? { networks } : {}),
    ...(local ? { reach: 'local' } : {}),
  }
  window.perkos = { remote: { status: async () => status }, onEvent: () => () => {} }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => { root.render(<DevicesSection />) })
    const addresses = container.querySelector('.devices-urls')
    expect(addresses.firstElementChild.textContent).toBe(local
      ? 'Open on this computer'
      : "This computer's addresses. Open one on the other device:")
    const codes = [...addresses.querySelectorAll('code')]
    if (kind === 'labeled') {
      expect(codes.map(code => [code.parentElement.textContent, code.textContent]))
        .toEqual(networks.map(({ label, url }) => [label + ' ' + url, url]))
    } else {
      expect([...addresses.children].slice(1)).toEqual(codes)
      expect(codes.map(code => code.textContent)).toEqual(urls)
    }
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('copies the invitation for the selected client and project and revokes a connected agent', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const writeText = vi.fn(async () => { throw new Error('Write permission denied.') })
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  const copyInvitation = vi.fn(async () => {})
  let agents = [{ id: 'local', name: 'Existing agent', permission: 'work', projectId: 'project', lastCallAt: Date.now() }]
  const revoke = vi.fn(async () => { agents = [] })
  window.runtimeAgentConnection = {
    copyInvitation,
    list: async () => agents,
  }
  window.perkos = {
    remote: { status: async () => ({ enabled: true, urls: ['http://127.0.0.1:3170'], devices: [], port: 3170 }), revoke },
    projects: { list: async () => [{ id: 'project', name: 'Menu board' }] },
    onEvent: () => () => {},
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const choose = async (label, value) => {
    await act(async () => { container.querySelector(`button[aria-label="${label}"]`).click() })
    await act(async () => { [...container.querySelectorAll('[role="option"]')].find(option => option.textContent === value).click() })
  }
  const copyButton = () => [...container.querySelectorAll('button')].find(button => button.textContent === 'Copy invitation prompt')
  try {
    await act(async () => { root.render(<DevicesSection />) })
    expect(container.textContent).toContain('Connect local agents')
    expect(container.textContent).toContain('Existing agent')
    expect(container.textContent).toContain('Last call')
    await choose('MCP client', 'OpenClaw')
    await choose('Agent permission', 'Work on tasks')
    expect(copyButton().disabled).toBe(true)
    await choose('Project or board', 'Menu board')
    await act(async () => { copyButton().click() })
    expect(copyInvitation).toHaveBeenCalledExactlyOnceWith('openclaw', 'work', 'project')
    expect(writeText).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Invitation copied. Paste it into your agent session.')
    await act(async () => { container.querySelector('button[aria-label="Revoke Existing agent"]').click() })
    expect(revoke).toHaveBeenCalledExactlyOnceWith('local')
    expect(container.textContent).not.toContain('Existing agent')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    delete window.runtimeAgentConnection
    delete navigator.clipboard
    vi.unstubAllGlobals()
  }
})

it.each(['own', 'date', 'tasks', 'both'])('creates an invitation for %s and shares the engine payload', async kind => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const address = 'http://studio.local:3170'
  const code = '042917'
  const fingerprint = '56E9-D81A-390B-05D2'
  const text = 'perkos-link://invite?' + new URLSearchParams({ address, code, fingerprint })
  const invite = vi.fn(async (_address, permission) => ({ id: 'invitation', code, fingerprint, text, permission, expiresAt: Date.now() + 60_000 }))
  const status = { enabled: false, urls: [], devices: [] }
  const enable = vi.fn(async () => ({ ...status, enabled: true, urls: [address + '/'] }))
  const cancelInvitation = vi.fn(async () => true)
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  window.perkos = {
    remote: { status: async () => status, enable, invite, cancelInvitation },
    bots: { list: async () => [{ id: 'cook', name: 'Cook' }, { id: 'reviewer', name: 'Reviewer' }] },
    projects: { list: async () => [{ id: 'menu', name: 'Menu' }] },
    onEvent: () => () => {},
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const click = element => act(async () => element.click())
  const button = name => [...container.querySelectorAll('button')].find(each => each.textContent === name)
  const input = name => [...container.querySelectorAll('label')].find(each => each.textContent.trim() === name).querySelector('input')
  const type = (element, value) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const date = '2099-11-27T17:00'
  const hasDate = kind === 'date' || kind === 'both'
  const hasLimit = kind === 'tasks' || kind === 'both'
  try {
    await act(async () => root.render(<DevicesSection />))
    await click(button('Invite a computer'))
    if (kind !== 'own') {
      await click(input('Someone else’s computer'))
      expect(input('Cook').checked).toBe(false)
      expect(input('Reviewer').checked).toBe(false)
      expect(button('Continue').disabled).toBe(true)
      await click(input('Cook'))
      await act(async () => {
        const project = container.querySelector('.invite-guest select')
        project.value = 'menu'
        project.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await click(input('see state'))
      await click(input('assign tasks'))
      expect(button('Continue').disabled).toBe(true)
      if (hasDate) await type(input('End date and time'), date)
      if (hasLimit) await type(input('Completed task limit'), '4')
      expect(container.querySelector('[aria-live="polite"]').textContent).toContain('1 agent, 1 project, may see state, assign tasks')
    } else {
      await click(input('One of my computers'))
      expect(container.querySelector('[aria-live="polite"]').textContent).toContain('All agents, all projects, may do everything')
    }
    await click(button('Continue'))
    expect(enable).toHaveBeenCalledOnce()
    expect(invite).toHaveBeenCalledExactlyOnceWith(address, kind === 'own'
      ? { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] }
      : { agents: ['cook'], projects: ['menu'], may: ['see state', 'assign tasks'],
        until: hasDate ? new Date(date).getTime() : undefined, taskLimit: hasLimit ? 4 : undefined })
    const details = container.querySelector('.computer-invitation')
    expect(details.textContent).toContain('042 917')
    expect(details.textContent).toContain('You will confirm it here before it gets access.')
    expect(QRCode.toDataURL).toHaveBeenLastCalledWith(text, expect.any(Object))
    await click(button('Copy invitation'))
    expect(writeText).toHaveBeenCalledExactlyOnceWith(text)
    expect(Object.fromEntries(new URL(writeText.mock.calls[0][0]).searchParams)).toEqual({ address, code, fingerprint })
    await click(button('Cancel invitation'))
    expect(cancelInvitation).toHaveBeenCalledExactlyOnceWith('invitation')
    expect(container.querySelector('.computer-invitation')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    delete navigator.clipboard
    vi.unstubAllGlobals()
  }
})
