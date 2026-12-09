import { PERKOS_API } from './perkos-addresses'
import type { SupportReceipt } from './support'

export class SupportRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

async function requestWithHeaders<T>(path: string, authorization: Record<string, string>, body?: unknown): Promise<T> {
  const response = await fetch(PERKOS_API + '/support/' + path, {
    headers: { ...authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new SupportRequestError('PerkOS Support is unavailable. Try again shortly.', 503) })
  if (!response.ok) {
    const payload = await response.json().catch(() => undefined)
    const message = payload?.error?.message
    throw new SupportRequestError(
      response.status < 500 && typeof message === 'string' ? message : 'PerkOS Support could not complete the request.',
      response.status,
    )
  }
  return response.json() as Promise<T>
}

async function request<T>(path: string, key: unknown, body?: unknown): Promise<T> {
  if (typeof key !== 'string' || !/^ps_[a-f0-9]{32}_[A-Za-z0-9_-]{43}$/.test(key)) {
    throw new SupportRequestError('Enter the support key provided by your team.', 401)
  }
  return requestWithHeaders<T>(path, { authorization: 'Bearer ' + key }, body)
}

function supportHandoffId(value: string): string {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)) throw new SupportRequestError('Enter a valid handoff ID.', 400)
  return value
}

export const supportClient = {
  submitWithSession: (headers: Record<string, string>, draft: unknown) => requestWithHeaders<SupportReceipt>('tickets', headers, draft),
  mineWithSession: (headers: Record<string, string>) => requestWithHeaders<SupportReceipt[]>('tickets', headers),
  submit: (key: unknown, draft: unknown) => request<SupportReceipt>('tickets', key, draft),
  mine: (key: unknown) => request<SupportReceipt[]>('tickets', key),
  role: (key: unknown) => request<{ role: 'reporter' | 'worker' }>('session', key),
  pending: (key: unknown) => request<Array<{ id: string; projectId: string; title: string; summary: string }>>('handoffs', key),
  handoff: (key: unknown, id: string) => request<{ projectId: string; title: string; summary: string; taskId?: string }>(
    'handoffs/' + supportHandoffId(id), key),
  link: (key: unknown, id: string, projectId: string) => request<{ taskId: string; projectId: string }>(
    'handoffs/' + supportHandoffId(id) + '/link', key, { projectId, taskId: id }),

}
