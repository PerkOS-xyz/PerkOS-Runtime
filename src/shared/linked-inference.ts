import { LOCAL_INFERENCE_RESERVATION as limits } from './contract'

export const LINKED_INFERENCE_REQUEST = 'inference.link.requestV1'
export const LINKED_INFERENCE_MODELS = 'inference.link.modelsV1'
export const LINKED_INFERENCE_RELEASE = 'inference.link.releaseV1'
export const LINKED_INFERENCE_START = 'inference.link.chatStartV1'
export const LINKED_INFERENCE_PULL = 'inference.link.chatPullV1'
export const LINKED_INFERENCE_CANCEL = 'inference.link.chatCancelV1'
export const LINKED_INFERENCE_ACTIVE = 'inference.link.activeV1'
export const LINKED_INFERENCE_CHUNK_BYTES = 16 * 1024
export const LINKED_INFERENCE_RESPONSE_BYTES = 1024 * 1024

export type LinkedInferenceMethod = typeof LINKED_INFERENCE_REQUEST | typeof LINKED_INFERENCE_MODELS
  | typeof LINKED_INFERENCE_RELEASE | typeof LINKED_INFERENCE_START | typeof LINKED_INFERENCE_PULL | typeof LINKED_INFERENCE_CANCEL
  | typeof LINKED_INFERENCE_ACTIVE

export function linkedInferenceMethod(method: unknown): method is LinkedInferenceMethod {
  return method === LINKED_INFERENCE_REQUEST || method === LINKED_INFERENCE_MODELS || method === LINKED_INFERENCE_RELEASE
    || method === LINKED_INFERENCE_START || method === LINKED_INFERENCE_PULL || method === LINKED_INFERENCE_CANCEL || method === LINKED_INFERENCE_ACTIVE
}

export interface LinkedInferenceStart {
  status: number
  contentType?: 'application/json' | 'text/event-stream'
}

export type LinkedInferenceChunk = { chunk: string } | { done: true }

export interface LinkedInferenceBinding {
  projectId: string
  seatId: string
  agentId: string
  revision: string
}

export interface LinkedInferencePeer { id: string; name: string; fingerprint: string }

export interface LinkedInferenceGrant { id: string; model: string; expiresAt: number; requestsLeft: number }

export interface LinkedInferenceOffer extends Omit<LinkedInferenceGrant, 'id'> {
  maxBodyBytes: number
  maxOutputTokens: number
}

export interface LinkedInferenceModels extends Pick<LinkedInferenceOffer, 'model' | 'maxBodyBytes' | 'maxOutputTokens' | 'requestsLeft'> {
  contextWindow: number
}

const boundedId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(value)
const fields = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

export function readLinkedInferenceBinding(value: unknown): LinkedInferenceBinding | undefined {
  const input = fields(value)
  if (input === undefined || Object.keys(input).length !== 4) return undefined
  const { projectId, seatId, agentId, revision } = input
  if (!boundedId(projectId) || !boundedId(seatId) || !boundedId(agentId)
    || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) return undefined
  return { projectId, seatId, agentId, revision }
}

const modelName = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256
const remaining = (value: unknown): value is number => typeof value === 'number'
  && Number.isSafeInteger(value) && value >= 0 && value <= limits.requests

export function readLinkedInferenceGrant(value: unknown): LinkedInferenceGrant | undefined {
  const input = fields(value)
  if (input === undefined || Object.keys(input).length !== 4) return undefined
  const { id, model, expiresAt, requestsLeft } = input
  if (!boundedId(id) || !modelName(model) || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)
    || expiresAt <= 0 || !remaining(requestsLeft)) return undefined
  return { id, model, expiresAt, requestsLeft }
}

export function readLinkedInferenceModels(value: unknown): LinkedInferenceModels | undefined {
  const input = fields(value)
  if (input === undefined || Object.keys(input).length !== 5) return undefined
  const { model, contextWindow, maxBodyBytes, maxOutputTokens, requestsLeft } = input
  if (!modelName(model) || typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow)
    || contextWindow <= limits.maxOutputTokens || maxBodyBytes !== limits.maxBodyBytes || maxOutputTokens !== limits.maxOutputTokens
    || !remaining(requestsLeft)) return undefined
  return { model, contextWindow, maxBodyBytes, maxOutputTokens, requestsLeft }
}
