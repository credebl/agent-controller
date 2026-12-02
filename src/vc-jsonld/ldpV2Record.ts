import { asArray } from '@credo-ts/core'

import { CREDENTIALS_V2_CONTEXT_URL } from './constants'

/** Tag marking a generic record as a received VCDM 2.0 `ldp_vc` credential. */
export const LDP_VC_V2_RECORD_TAG = 'ldpVcV2'

/** Whether a JSON-LD credential uses the VCDM 2.0 base context as its first context. */
export function isVcdm2JsonLdCredential(credential: unknown): boolean {
  if (!credential || typeof credential !== 'object') return false
  return asArray((credential as { '@context'?: unknown })['@context'])[0] === CREDENTIALS_V2_CONTEXT_URL
}

/** Subject ids of the first credential in a stored VCDM 2.0 record's `credentials`. */
export function getVcdm2SubjectIds(credentials: unknown): string[] {
  const first = Array.isArray(credentials) ? credentials[0] : undefined
  return asArray((first as { credentialSubject?: unknown } | undefined)?.credentialSubject)
    .map((subject) => (subject as { id?: unknown } | undefined)?.id)
    .filter((id): id is string => typeof id === 'string')
}
