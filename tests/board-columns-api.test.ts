import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createApi, type ApiHost } from '../src/main/api'
import { linkCall } from '../src/main/link-permission'
import { buildApi } from '../src/shared/client'
import { LINK_ACTIONS, type LinkPermission } from '../src/shared/contract'
import { AT_THE_WINDOW } from '../src/shared/initiator'

const transport = { pickFolder: async () => undefined, openExternal: async () => undefined }

it('passes split confirmation through the local desktop client only', async () => {
  const result = { id: 'task' }
  const confirmTaskSplit = vi.fn(() => result)
  const ctx = { projects: { confirmTaskSplit } } as unknown as Context
  const hosts: ApiHost[] = [
    { ...transport, local: false, scope: 'act' },
    { ...transport, local: false, scope: 'coordinate' },
    { ...transport, local: false, scope: 'view' },
    { ...transport, local: false, peer: 'linked', asking: AT_THE_WINDOW },
    { ...transport, local: false, peer: 'linked', asking: { for: { kind: 'agent', agentId: 'builder' } } },
  ]
  const connect = (host: ApiHost) => {
    const { handlers } = createApi(ctx, host)
    return buildApi(async <T>(method: string, ...args: unknown[]) => handlers[method]!(...args) as T, () => () => {})
  }
  for (const host of hosts) {
    await expect(connect(host).tasks.confirmSplit('task', 'attempt', 'revision')).rejects.toThrow()
  }
  const grant: LinkPermission = { projects: 'all', agents: 'all', may: [...LINK_ACTIONS], givenAt: 1, givenBy: 'person', completed: 0 }
  expect(linkCall(ctx, grant, 'tasks.confirmSplit', ['task', 'attempt', 'revision']).allowed).toBe(false)
  expect(confirmTaskSplit).not.toHaveBeenCalled()
  await expect(connect({ ...transport, local: true }).tasks.confirmSplit('task', 'attempt', 'revision')).resolves.toBe(result)
  expect(confirmTaskSplit).toHaveBeenCalledExactlyOnceWith('task', 'attempt', 'revision', { kind: 'person' })
})
