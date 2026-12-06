export const ES256 = 'ES256'
export const P256 = 'P-256'
export const X25519 = 'x25519'
export const X25519_JWK_CURVE = 'X25519'
export const LEGACY_PROOF_MAX_CHARS = 4096

export function isCurveShare(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
}

// RFC 9964, section 5. These sizes describe encoding, not trust or signature validity.
const ML_DSA = {
  'ML-DSA-44': { publicKeyBytes: 1312, signatureBytes: 2420 },
  'ML-DSA-65': { publicKeyBytes: 1952, signatureBytes: 3309 },
  'ML-DSA-87': { publicKeyBytes: 2592, signatureBytes: 4627 },
} as const

type MlDsaAlgorithm = keyof typeof ML_DSA

interface MlDsaPublicJwk {
  kty: 'AKP'
  alg: MlDsaAlgorithm
  pub: string
}

function isMlDsaAlgorithm(value: unknown): value is MlDsaAlgorithm {
  return typeof value === 'string' && Object.hasOwn(ML_DSA, value)
}

function fitsBase64url(value: unknown, bytes: number): value is string {
  if (typeof value !== 'string' || value.length !== Math.ceil(bytes * 4 / 3)) return false
  return Buffer.from(value, 'base64url').toString('base64url') === value
}

export function readMlDsaPublicJwk(value: unknown): MlDsaPublicJwk | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const { kty, alg, pub, priv } = value as Record<string, unknown>
  if (kty !== 'AKP' || priv !== undefined || !isMlDsaAlgorithm(alg) || !fitsBase64url(pub, ML_DSA[alg].publicKeyBytes)) return undefined
  return { kty, alg, pub }
}

export function hasMlDsaSignatureSize(alg: unknown, signature: unknown): boolean {
  return isMlDsaAlgorithm(alg) && fitsBase64url(signature, ML_DSA[alg].signatureBytes)
}
