import { generateKeyPairSync } from 'node:crypto'

/**
 * Post-quantum (ML-DSA, FIPS 204) signatures are a PREVIEW feature, off by default.
 *
 * With `PQC_PREVIEW_ENABLED` unset or false the agent behaves exactly as before: no backend accepts JWK kty `AKP` or
 * the `ML-DSA-44/65/87` algorithms, and the REST API rejects them. ES256 / EdDSA stay the defaults even when the
 * preview is on; ML-DSA is only used when a caller asks for an ML-DSA key type.
 *
 * The flag is read on every call so tests can change the environment without reloading modules.
 */
export const PQC_PREVIEW_ENV = 'PQC_PREVIEW_ENABLED'

export const ML_DSA_ALGORITHMS = ['ML-DSA-44', 'ML-DSA-65', 'ML-DSA-87'] as const
export type MlDsaAlgorithm = (typeof ML_DSA_ALGORITHMS)[number]

export function isMlDsaAlgorithm(alg: unknown): alg is MlDsaAlgorithm {
  return typeof alg === 'string' && (ML_DSA_ALGORITHMS as readonly string[]).includes(alg)
}

let nodeMlDsaAvailable: boolean | undefined

/** Whether this Node runtime can create ML-DSA keys (Node 24.7+ built against OpenSSL 3.5+). */
export function isNodeMlDsaAvailable(): boolean {
  if (nodeMlDsaAvailable === undefined) {
    try {
      ;(generateKeyPairSync as unknown as (type: string) => unknown)('ml-dsa-44')
      nodeMlDsaAvailable = true
    } catch {
      nodeMlDsaAvailable = false
    }
  }
  return nodeMlDsaAvailable
}

export function isPqcPreviewEnabled(): boolean {
  const value = process.env[PQC_PREVIEW_ENV]
  if (value === undefined || value.trim() === '') return false
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

/** Error text used everywhere an ML-DSA request is refused because the preview is off. */
export const PQC_PREVIEW_DISABLED_MESSAGE = `ML-DSA (post-quantum) signatures are a preview feature. Set ${PQC_PREVIEW_ENV}=true to enable them.`

/** REST `keyType` values for ML-DSA keys, next to Askar's `ed25519`, `p256`, ... */
export const ML_DSA_KEY_TYPES = {
  'ml-dsa-44': 'ML-DSA-44',
  'ml-dsa-65': 'ML-DSA-65',
  'ml-dsa-87': 'ML-DSA-87',
} as const satisfies Record<string, MlDsaAlgorithm>
export type MlDsaKeyType = keyof typeof ML_DSA_KEY_TYPES

export function mlDsaAlgorithmForKeyType(keyType: unknown): MlDsaAlgorithm | undefined {
  return typeof keyType === 'string' ? ML_DSA_KEY_TYPES[keyType as MlDsaKeyType] : undefined
}
