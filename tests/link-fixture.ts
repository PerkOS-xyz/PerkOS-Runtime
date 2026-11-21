import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { LINK_ACTIONS } from '../src/shared/contract'
import type { Nodes } from '../src/main/core/nodes'
import type { RemoteAccess } from '../src/main/remote'
import { readJson, writeJson } from '../src/main/core/store'

export async function approvePending(nodes: Nodes, remote: RemoteAccess, pending: { id: string; check: string }) {
  if (!remote.approveLink(pending.id, pending.check)) throw new Error('Could not approve the test link.')
  const node = await nodes.finishLink(pending.id)
  if (node === undefined) throw new Error('Test link is still waiting.')
  return node
}

export async function linkComputers(nodes: Nodes, remote: RemoteAccess, byAccount = false) {
  const address = 'http://127.0.0.1:' + remote.port
  const code = byAccount ? '' : remote.invite(address).code
  return approvePending(nodes, remote, await nodes.link(address, code))
}

// Seed a saved, pre-upgrade link for transport and permission tests.
export function legacyComputer(dataDir: string, name: string, nodeId: string) {
  const token = randomBytes(32).toString('base64url')
  const deviceId = randomUUID()
  const file = join(dataDir, 'devices.json')
  writeJson(file, [...readJson(file, []) as unknown[], {
    id: deviceId, name, nodeId, tokenHash: createHash('sha256').update(token).digest('hex'), pairedAt: Date.now(),
    permission: { agents: "all", projects: "all", may: LINK_ACTIONS, completed: 0, givenAt: Date.now(), givenBy: "Test" },
  }])
  return { token, deviceId }
}
