import type { MlDsaAlgorithm } from '../pqcPreview'
import type { KeyObject, webcrypto } from 'node:crypto'

import { createPublicKey, verify } from 'node:crypto'

// `@types/node` 24+ only exposes JsonWebKey under the webcrypto namespace.
type JsonWebKey = webcrypto.JsonWebKey & Record<string, unknown>

/**
 * ML-DSA keys as JWK kty `AKP` (RFC 9964): `pub` is the raw public key, `priv` the 32 byte seed, both base64url.
 * Shared by the Node and OpenBao KMS backends of the ML-DSA preview.
 */
export interface AkpPublicJwk {
  kty: 'AKP'
  alg: MlDsaAlgorithm
  pub: string
  kid?: string
}

export interface AkpPrivateJwk extends AkpPublicJwk {
  priv: string
}

/** Raw public key sizes from FIPS 204. */
export const ML_DSA_PUBLIC_KEY_LENGTHS: Record<MlDsaAlgorithm, number> = {
  'ML-DSA-44': 1312,
  'ML-DSA-65': 1952,
  'ML-DSA-87': 2592,
}

export function isAkpJwk(jwk: unknown): jwk is AkpPublicJwk {
  return typeof jwk === 'object' && jwk !== null && (jwk as { kty?: unknown }).kty === 'AKP'
}

export function toAkpPublicJwk(jwk: AkpPublicJwk): AkpPublicJwk {
  return { kty: 'AKP', alg: jwk.alg, pub: jwk.pub, ...(jwk.kid ? { kid: jwk.kid } : {}) }
}

export function akpPublicKeyObject(jwk: AkpPublicJwk): KeyObject {
  return createPublicKey({ key: toAkpPublicJwk(jwk) as unknown as JsonWebKey, format: 'jwk' })
}

/** Pure ML-DSA verification with an empty context, as RFC 9964 requires for JOSE and COSE. */
export function verifyMlDsa(jwk: AkpPublicJwk, data: Uint8Array, signature: Uint8Array): boolean {
  return verify(null, data, akpPublicKeyObject(jwk), signature)
}

/**
 * Converts an ML-DSA public key in any of the encodings key stores return (PEM or base64 DER SPKI, or base64 raw key)
 * to an AKP JWK.
 */
export function akpPublicJwkFromEncodedKey(alg: MlDsaAlgorithm, encoded: string): AkpPublicJwk {
  const trimmed = encoded.trim()
  if (trimmed.startsWith('-----BEGIN')) {
    const jwk = createPublicKey(trimmed).export({ format: 'jwk' }) as unknown as AkpPublicJwk
    return toAkpPublicJwk({ ...jwk, alg })
  }
  const bytes = Buffer.from(trimmed, 'base64')
  if (bytes.length === ML_DSA_PUBLIC_KEY_LENGTHS[alg]) {
    return { kty: 'AKP', alg, pub: bytes.toString('base64url') }
  }
  const jwk = createPublicKey({ key: bytes, format: 'der', type: 'spki' }).export({
    format: 'jwk',
  }) as unknown as AkpPublicJwk
  return toAkpPublicJwk({ ...jwk, alg })
}
