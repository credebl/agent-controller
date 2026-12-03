import { asArray } from '@credo-ts/core'

import { CREDENTIALS_V2_CONTEXT_URL } from './constants'

/** Tag marking a generic record as a received VCDM 2.0 `ldp_vc` credential. */
export const LDP_VC_V2_RECORD_TAG = 'ldpVcV2'

/** Whether a JSON-LD credential uses the VCDM 2.0 base context as its first context. */
export function isVcdm2JsonLdCredential(credential: unknown): boolean {
  if (!credential || typeof credential !== 'object') return false
  return asArray((credential as { '@context'?: unknown })['@context'])[0] === CREDENTIALS_V2_CONTEXT_URL
}

/**
 * Whether every proof of a JSON-LD credential or presentation is a W3C Data Integrity proof (`DataIntegrityProof`,
 * e.g. `eddsa-jcs-2022`). Credo signs, stores, presents and verifies those natively (with the patches in
 * `patches/@credo-ts+*`), so the VCDM 2.0 wrappers in this repo only handle the legacy Ed25519 signature suites.
 */
export function hasDataIntegrityProof(document: unknown): boolean {
  if (!document || typeof document !== 'object') return false
  const proofs = asArray((document as { proof?: unknown }).proof)
  return (
    proofs.length > 0 &&
    proofs.every((proof) => (proof as { type?: unknown } | undefined)?.type === 'DataIntegrityProof')
  )
}

/** Subject ids of each credential in a stored VCDM 2.0 record's `credentials`, one list per credential. */
export function getVcdm2SubjectIds(credentials: unknown): string[][] {
  if (!Array.isArray(credentials)) return []
  return credentials.map((credential) =>
    asArray((credential as { credentialSubject?: unknown } | undefined)?.credentialSubject)
      .map((subject) => (subject as { id?: unknown } | undefined)?.id)
      .filter((id): id is string => typeof id === 'string'),
  )
}
