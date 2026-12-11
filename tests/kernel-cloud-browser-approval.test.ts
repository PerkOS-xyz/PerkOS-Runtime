import { expect, describe, it, vi } from 'vitest'
import { createCloudBrowserApproval, type CloudBrowserRequest } from '../src/main/core/kernel-cloud-browser-approval'

const origin = 'https://signin.example.test'
const accountId = '0x' + 'a'.repeat(40)
const scope = { organizationId: 'org', projectId: 'desk' }
const plan = { accountId, principalId: 'principal', sourceOrigin: 'https://source.example.test',
  destinationOrigin: 'https://destination.example.test', intent: { intentKey: 'exact',
    source: { scope, authority: { authorityId: 'source', authorityEpoch: 1 } },
    destination: { scope, authority: { authorityId: 'destination', authorityEpoch: 2 } } } }
const handle = 'pcra_' + 'a'.repeat(43)
const soon = (offset = 8_000) => new Date(Date.now() + offset).toISOString()

function browser(request = vi.fn<Parameters<typeof createCloudBrowserApproval>[0]['request']>()) {
  const open = vi.fn<(url: string) => void>()
  const options = { browserOrigin: origin, deviceId: 'device', deviceEpoch: 2, request }
  const approval = createCloudBrowserApproval(options, 'binding', open)
  return { request, options, open, approval }
}

describe('Cloud browser approval in the desktop', () => {
  it('opens only the browser code and collects a separate approval for the exact plan', async () => {
    const { request, open, approval } = browser()
    request.mockResolvedValueOnce({ expiresAt: soon() }).mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'approved', handle, expiresAt: soon(4_000) })
    await expect(approval(plan, new AbortController().signal)).resolves.toBe(handle)
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^https:\/\/signin\.example\.test\/cloud-reservation#crb_[A-Za-z0-9_-]{43}$/))
    const start = request.mock.calls[0]![0] as Extract<CloudBrowserRequest, { action: 'start' }>
    const { subject, code, collectorSecret } = start.body
    expect(subject).toEqual({ ...plan, bindingId: 'binding', deviceId: 'device', deviceEpoch: 2 })
    expect(open.mock.calls[0]![0]).toBe(origin + '/cloud-reservation#' + code)
    expect(collectorSecret).toMatch(/^crs_[A-Za-z0-9_-]{43}$/)
    expect(collectorSecret.slice(4)).not.toBe(code.slice(4))
    expect(request.mock.calls.slice(1).map(each => each[0])).toEqual([
      { action: 'collect', body: { collectorSecret } }, { action: 'collect', body: { collectorSecret } },
    ])
    expect(request.mock.calls.every(each => each[1] === accountId)).toBe(true)
  })

  it('refuses any noncanonical browser enrollment and opens nothing after an invalid start', async () => {
    const { request, open, approval, options } = browser()
    for (const browserOrigin of ['http://signin.example.test', origin + '/outside', origin + '/?code=a']) {
      expect(() => createCloudBrowserApproval({ ...options, browserOrigin }, 'binding', open)).toThrow('invalid')
    }
    request.mockResolvedValueOnce({ expiresAt: soon(360_000), approval: handle })
    await expect(approval(plan, new AbortController().signal)).rejects.toThrow('could not be collected')
    expect(open).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('stops after an uncertain or already consumed collection and never returns an expired handle', async () => {
    for (const outcome of [new Error(handle), { status: 'collected' }, { status: 'approved', handle, expiresAt: soon(-1) }]) {
      const { request, approval } = browser()
      request.mockResolvedValueOnce({ expiresAt: soon() })
      if (outcome instanceof Error) request.mockRejectedValueOnce(outcome)
      else request.mockResolvedValueOnce(outcome)
      await expect(approval(plan, new AbortController().signal)).rejects.toThrow('could not be collected')
      expect(request).toHaveBeenCalledTimes(2)
    }
  })

  it('aborts while waiting for the signed browser result without collecting again', async () => {
    const { request, approval } = browser()
    const controller = new AbortController()
    request.mockResolvedValueOnce({ expiresAt: soon() }).mockImplementationOnce(async () => {
      controller.abort(new Error('Runtime closed'))
      return { status: 'pending' }
    })
    await expect(approval(plan, controller.signal)).rejects.toThrow('Runtime closed')
    expect(request).toHaveBeenCalledTimes(2)
  })
})
