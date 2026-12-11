import { createPrivateKey, X509Certificate } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import type { KernelProjectTarget } from '../../shared/kernel-execution'
import { field } from './json'
import { matchesLocalCloudReservation } from './kernel-execution'
import type { Secrets } from './secrets'

const maxBytes = 32 * 1024
const invalid = () => new Error('The local Cloud reservation enrollment is invalid.')

function fields<Key extends string>(value: unknown, ...keys: Key[]): value is Record<Key, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

const id = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)
const epoch = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
function origin(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const url = URL.parse(value)
  return url?.protocol === 'https:' && url.origin === value
}

function target(value: unknown): KernelProjectTarget {
  if (!fields(value, 'scope', 'authority') || !fields(value.scope, 'organizationId', 'projectId')
    || !fields(value.authority, 'authorityId', 'authorityEpoch')) throw invalid()
  const { organizationId, projectId } = value.scope
  const { authorityId, authorityEpoch } = value.authority
  if (!id(organizationId) || !id(projectId) || !id(authorityId) || !epoch(authorityEpoch)) throw invalid()
  return { scope: { organizationId, projectId }, authority: { authorityId, authorityEpoch } }
}

function certificates(value: unknown): X509Certificate[] {
  if (typeof value !== 'string') throw invalid()
  const blocks = value.match(/-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g)
  if (!blocks || blocks.join('').replace(/\s/g, '') !== value.replace(/\s/g, '')) throw invalid()
  return blocks.map(block => new X509Certificate(block))
}

/** Read only the operator's bounded, public enrollment record. No credentials travel at startup. */
export async function readCloudReservationEnrollment(dataDir: string, secrets: Secrets, browserOrigin: string) {
  const file = join(dataDir, 'kernel-cloud-reservation.json')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (field(error, 'code') === 'ENOENT') return undefined
    throw error
  })
  if (!handle) return
  let value: unknown
  try {
    const info = await handle.stat()
    const named = await lstat(file)
    if (!info.isFile() || !named.isFile() || named.dev !== info.dev || named.ino !== info.ino || info.size > maxBytes) throw invalid()
    const bytes = Buffer.alloc(info.size + 1)
    let size = 0
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    if (size !== info.size) throw invalid()
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)))
  } finally {
    await handle.close()
  }
  if (!fields(value, 'bindingId', 'accountId', 'principalId', 'deviceId', 'deviceEpoch', 'sourceOrigin', 'destinationOrigin',
    'source', 'destination', 'issuer', 'destinationCertificate')) throw invalid()
  const { bindingId, accountId, principalId, deviceId, deviceEpoch, sourceOrigin, destinationOrigin, issuer } = value
  if (!id(bindingId) || typeof accountId !== 'string' || !/^0x[a-f0-9]{40}$/.test(accountId) || !id(principalId)
    || !id(deviceId) || !epoch(deviceEpoch) || !origin(sourceOrigin) || !origin(destinationOrigin) || !origin(browserOrigin)
    || !fields(issuer, 'origin', 'ca', 'certificate') || !origin(issuer.origin)) throw invalid()
  const enrollment = { bindingId, accountId, principalId, sourceOrigin, destinationOrigin,
    source: target(value.source), destination: target(value.destination) }
  if (!matchesLocalCloudReservation(dataDir, enrollment)) throw invalid()
  const ca = certificates(issuer.ca)
  const client = certificates(issuer.certificate)
  const destination = certificates(value.destinationCertificate)
  if (destination.length !== 1 || secrets.storesKeyOnSameDisk() || !(await secrets.available())) throw invalid()
  const key = await secrets.get(`kernel-cloud-reservation/${bindingId}/issuer-key`)
  if (!key || !client[0]?.checkPrivateKey(createPrivateKey(key))) throw invalid()
  return {
    destinationCertificate: destination[0]!.toString(),
    issuer: { origin: issuer.origin, ca: ca.join('\n'), cert: client.join('\n'), key, enrollment },
    browserApproval: { browserOrigin, deviceId, deviceEpoch },
  }
}
