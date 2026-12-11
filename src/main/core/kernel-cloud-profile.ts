import { createHash, createPrivateKey, X509Certificate } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { KernelProjectTarget } from '../../shared/kernel-execution'
import { field } from './json'
import { localCloudReservationBinding } from './kernel-execution'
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

async function readLocalFile(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (field(error, 'code') === 'ENOENT') return undefined
    throw error
  })
  if (!handle) return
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
    return bytes.subarray(0, size)
  } finally {
    await handle.close()
  }
}

async function readCloudProfile(dataDir: string, browserOrigin: string, project?: { id: string; orgId: string }) {
  const bytes = await readLocalFile(join(dataDir, 'kernel-cloud-reservation.json'))
  if (!bytes) return
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!fields(value, 'bindingId', 'accountId', 'principalId', 'deviceId', 'deviceEpoch', 'sourceOrigin', 'destinationOrigin',
    'source', 'destination', 'issuer', 'destinationCertificate')) throw invalid()
  const { bindingId, accountId, principalId, deviceId, deviceEpoch, sourceOrigin, destinationOrigin, issuer } = value
  if (!id(bindingId) || typeof accountId !== 'string' || !/^0x[a-f0-9]{40}$/.test(accountId) || !id(principalId)
    || !id(deviceId) || !epoch(deviceEpoch) || !origin(sourceOrigin) || !origin(destinationOrigin) || !origin(browserOrigin)
    || !fields(issuer, 'origin', 'ca', 'certificate') || !origin(issuer.origin)) throw invalid()
  const enrollment = { bindingId, accountId, principalId, sourceOrigin, destinationOrigin,
    source: target(value.source), destination: target(value.destination) }
  const binding = localCloudReservationBinding(dataDir, enrollment, project)
  if (sourceOrigin === destinationOrigin || !isDeepStrictEqual(enrollment.source.scope, enrollment.destination.scope)
    || isDeepStrictEqual(enrollment.source, enrollment.destination) || !binding) throw invalid()
  const ca = certificates(issuer.ca)
  const client = certificates(issuer.certificate)
  const destination = certificates(value.destinationCertificate)
  if (destination.length !== 1) throw invalid()
  return {
    revision: createHash('sha256').update(binding).update(bytes).digest('hex'),
    ref: `kernel-cloud-reservation/${bindingId}/issuer-key`,
    clientCertificate: client[0]!,
    destinationCertificate: destination[0]!.toString(),
    issuer: { origin: issuer.origin, ca: ca.join('\n'), cert: client.join('\n'), enrollment },
    browserApproval: { browserOrigin, deviceId, deviceEpoch },
  }
}

/** Read the operator's public record and retrieve the protected key without contacting the issuer. */
export async function readCloudReservationEnrollment(dataDir: string, secrets: Secrets, browserOrigin: string) {
  const profile = await readCloudProfile(dataDir, browserOrigin)
  if (!profile) return
  if (secrets.storesKeyOnSameDisk() || !(await secrets.available())) throw invalid()
  const { ref, clientCertificate, issuer, browserApproval, destinationCertificate } = profile
  const key = await secrets.get(ref)
  if (!key || !clientCertificate.checkPrivateKey(createPrivateKey(key))) throw invalid()
  return { destinationCertificate, issuer: { ...issuer, key }, browserApproval }
}

export interface CloudBoardEnrollment extends KernelProjectTarget {
  runtimeProjectId: string
  runtimeOrgId: string
  localTaskId: string
  planningRevision: string
  kernelTaskId: string
  kernelTaskRevision: number
  accountId: string
  principalId: string
  configurationRef: string
  origin: string
  certificate: string
  fingerprint: string
  intent: string
  startRequestId?: string
  approval?: CloudBoardApproval
  token?: string
}

export type CloudBoardApproval = { bindingId: string; approvalId: string }
export type CloudBoardRunRef = { runId: string; attemptId: string }
export type CloudBoardEnrollmentLoader = (run?: CloudBoardRunRef) => Promise<CloudBoardEnrollment | undefined>

const cloudBoardFields = ['runtimeProjectId', 'runtimeOrgId', 'localTaskId', 'planningRevision', 'kernelTaskId',
  'kernelTaskRevision', 'accountId', 'principalId', 'configurationRef', 'origin', 'certificate', 'target'] as const
export const startRequestIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{42}$/
export const scopedCloudToken = {
  start: /^pks_start_[A-Za-z0-9_-]{43}$/,
  follow: /^pks_follow_[A-Za-z0-9_-]{43}$/,
} as const

export async function readCloudBoardEnrollment(dataDir: string, secrets: Secrets,
  run?: CloudBoardRunRef): Promise<CloudBoardEnrollment | undefined> {
  const bytes = await readLocalFile(join(dataDir, 'kernel-cloud-board.json'))
  if (!bytes) return
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  const scoped = fields(value, ...cloudBoardFields, 'startRequestId')
  const managed = fields(value, ...cloudBoardFields, 'approval')
  if (!scoped && !managed && !fields(value, ...cloudBoardFields)) throw invalid()
  const selection = field(value, 'approval')
  let approval: CloudBoardApproval | undefined
  if (managed) {
    if (!fields(selection, 'bindingId', 'approvalId') || !id(selection.bindingId) || !id(selection.approvalId)) throw invalid()
    approval = { bindingId: selection.bindingId, approvalId: selection.approvalId }
  }
  const startRequestId = field(value, 'startRequestId')
  if (scoped && (typeof startRequestId !== 'string' || !startRequestIdPattern.test(startRequestId))) throw invalid()
  if (run && (!id(run.runId) || !id(run.attemptId))) throw invalid()
  const { runtimeProjectId, runtimeOrgId, localTaskId, planningRevision, kernelTaskId, kernelTaskRevision, accountId, principalId,
    configurationRef } = value
  if (!id(runtimeProjectId) || !id(runtimeOrgId) || !id(localTaskId) || !id(kernelTaskId) || !epoch(kernelTaskRevision)
    || !id(principalId) || !id(configurationRef) || !origin(value.origin) || typeof planningRevision !== 'string'
    || !/^[a-f0-9]{64}$/.test(planningRevision) || typeof accountId !== 'string' || !/^0x[a-f0-9]{40}$/.test(accountId)) throw invalid()
  const [leaf, ...extra] = certificates(value.certificate)
  if (!leaf || extra.length || secrets.storesKeyOnSameDisk() || !await secrets.available()) throw invalid()
  const bound = target(value.target)
  const fingerprint = leaf.fingerprint256
  const descriptor = { runtimeProjectId, runtimeOrgId, localTaskId, planningRevision, kernelTaskId, kernelTaskRevision,
    accountId, principalId, configurationRef, origin: value.origin, fingerprint,
    ...(typeof startRequestId === 'string' && { startRequestId }), ...(approval && { approval }), ...bound }
  const intent = createHash('sha256').update(JSON.stringify(descriptor)).digest('hex')
  const record = { ...descriptor, intent, certificate: leaf.toString() }
  if (approval) return record
  const reference = `kernel-cloud-board/${intent}`
  if (scoped) {
    const suffix = run ? `runs/${run.runId}/attempts/${run.attemptId}/follow` : 'token'
    const token = await secrets.get(`${reference}/${suffix}`)
    const expected = scopedCloudToken[run ? 'follow' : 'start']
    return { ...record, ...(typeof token === 'string' && expected.test(token) && { token }) }
  }
  const token = await secrets.get(`${reference}/token`)
  if (typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token) || /^pks_(?:start|follow)_/.test(token)) throw invalid()
  return { ...record, token }
}

export async function provisionCloudReservationKey(dataDir: string, secrets: Secrets, browserOrigin: string,
  project: { id: string; orgId: string }, dialogs: {
    authorized(): boolean
    pick(): Promise<string | undefined>
    confirm(bindingId: string, issuerOrigin: string, replacing: boolean): Promise<boolean>
  }): Promise<boolean> {
  try {
    if (!dialogs.authorized() || secrets.storesKeyOnSameDisk() || !(await secrets.available())) throw invalid()
    const profile = await readCloudProfile(dataDir, browserOrigin, project)
    if (!profile) throw invalid()
    const current = () => readCloudProfile(dataDir, browserOrigin, project)
    const selected = await dialogs.pick()
    if (!selected) return false
    if ((await current())?.revision !== profile.revision || !dialogs.authorized()) throw invalid()
    const bytes = await readLocalFile(selected)
    if (!bytes) throw invalid()
    const pem = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim()
    if (!/^-----BEGIN ((?:(?:EC|RSA) )?PRIVATE KEY)-----\r?\n[A-Za-z0-9+/=\r\n]+-----END \1-----$/.test(pem)) throw invalid()
    const key = createPrivateKey(pem)
    if (!profile.clientCertificate.checkPrivateKey(key)) throw invalid()
    const replacing = secrets.has(profile.ref)
    if (!await dialogs.confirm(profile.issuer.enrollment.bindingId, profile.issuer.origin, replacing)) return false
    if ((await current())?.revision !== profile.revision || !dialogs.authorized() || replacing !== secrets.has(profile.ref)) throw invalid()
    await secrets.set(profile.ref, pem)
    return true
  } catch { // The picker, parser or keychain error may include a path or credential.
    throw new Error('Could not save the Cloud reservation key. Check the local enrollment, matching PEM and system keychain.')
  }
}
