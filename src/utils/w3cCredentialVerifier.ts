import type { BitstringStatusVerificationResult } from './bitstringStatusVerifier'
import type { VerifyCredentialResponse } from '../controllers/types'
import type { Agent } from '@credo-ts/core'

import {
  JsonTransformer,
  Jwt,
  W3cJsonLdVerifiableCredential,
  W3cV2DataIntegrityVerifiableCredential,
} from '@credo-ts/core'

import { BadRequestError } from '../errors/errors'
import { CREDENTIALS_V2_CONTEXT_URL } from '../vc-jsonld/constants'
import { hasDataIntegrityProof } from '../vc-jsonld/ldpV2Record'
import { verifyV2Credential } from '../vc-jsonld/verifyV2Credential'

import { verifyBitstringStatus } from './bitstringStatusVerifier'
import { assertTrustedIssuerDids } from './trustedIssuers'

const BITSTRING_STATUS_LIST_ENTRY_TYPE = 'BitstringStatusListEntry'

/** The parts of an agent, or tenant agent, that verification uses. */
export type W3cVerifierAgent = Pick<Agent, 'context' | 'w3cCredentials' | 'w3cV2Credentials'>

/**
 * Verifies a W3C credential (JSON-LD or JWT, VCDM 1.1 or 2.0) outside any exchange protocol: signature, validity
 * period, `trustedIssuers` when given, and its Bitstring Status List entry. A credential whose status is of another
 * type is not valid, unless `verifyCredentialStatus` is `false`.
 */
export async function verifyW3cCredential(
  agent: W3cVerifierAgent,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  { credential, ...credentialOptions }: any,
): Promise<VerifyCredentialResponse> {
  assertTrustedIssuerDids(credentialOptions.trustedIssuers)
  const isV2 = isVcdm2Credential(credential)
  const credoVerificationOptions = withDisabledCredoStatusCheck(credential, credentialOptions)
  let signedCred: any

  if (typeof credential === 'string') {
    signedCred = isV2
      ? await agent.w3cV2Credentials.verifyCredential({ credential, ...credoVerificationOptions })
      : ((await agent.w3cCredentials.verifyCredential({
          credential,
          ...credoVerificationOptions,
        })) as unknown as {
          isValid: boolean
          [key: string]: unknown
        })
  } else if (isV2 && hasDataIntegrityProof(credential)) {
    // DataIntegrityProof (e.g. eddsa-jcs-2022) is verified by Credo; the status is checked below.
    signedCred = await agent.w3cV2Credentials.verifyCredential({
      credential: W3cV2DataIntegrityVerifiableCredential.fromObject(credential),
      ...credoVerificationOptions,
    })
    // Credo checks the proof of a Data Integrity credential but not its validity period
    const message = signedCred.isValid
      ? getValidityPeriodError(credential, agent.context.config.validitySkewSeconds * 1000)
      : undefined
    if (message) signedCred = { ...signedCred, isValid: false, error: { message } }
  } else if (isV2) {
    if (credentialOptions.trustedIssuers !== undefined) {
      throw new BadRequestError('"trustedIssuers" is not supported for VCDM 2.0 JSON-LD credentials.')
    }
    signedCred = await verifyV2Credential(agent.context, { credential, ...credentialOptions })
  } else {
    const transformedCredential = JsonTransformer.fromJSON(credential, W3cJsonLdVerifiableCredential)
    signedCred = (await agent.w3cCredentials.verifyCredential({
      credential: transformedCredential,
      ...credoVerificationOptions,
    })) as unknown as { isValid: boolean; [key: string]: unknown }
  }

  const status = requireCheckedStatus(
    credential,
    await verifyBitstringStatus(agent.context, credential),
    credentialOptions.verifyCredentialStatus,
  )
  const verified = signedCred.isValid && status.verified && !status.revoked

  return {
    ...signedCred,
    isValid: verified,
    verified,
    revocation: status,
  }
}

function getValidityPeriodError(
  { validFrom, validUntil }: Record<string, unknown>,
  clockSkewMs: number,
): string | undefined {
  // Written so that a date that cannot be parsed (NaN) fails too
  if (validFrom !== undefined && !(Date.parse(String(validFrom)) <= Date.now() + clockSkewMs)) {
    return `Credential is not valid before ${String(validFrom)}`
  }
  if (validUntil !== undefined && !(Date.parse(String(validUntil)) >= Date.now() - clockSkewMs)) {
    return `Credential expired on ${String(validUntil)}`
  }
  return undefined
}

/** A `credentialStatus` that was not checked must not look like one that was checked and is not revoked. */
function requireCheckedStatus(
  credential: unknown,
  status: BitstringStatusVerificationResult,
  verifyCredentialStatus: unknown,
): BitstringStatusVerificationResult {
  if (status.checked || verifyCredentialStatus === false || !getClaims(credential)?.credentialStatus) return status
  return {
    ...status,
    verified: false,
    error: 'The credentialStatus type is not supported, so revocation could not be checked',
  }
}

function withDisabledCredoStatusCheck(credential: unknown, options: Record<string, unknown>): Record<string, unknown> {
  if ('verifyCredentialStatus' in options || !hasBitstringStatusEntry(credential)) {
    return options
  }
  return { ...options, verifyCredentialStatus: false }
}

function hasBitstringStatusEntry(credential: unknown): boolean {
  const raw = getClaims(credential)?.credentialStatus
  const statuses = Array.isArray(raw) ? raw : [raw]
  return statuses.some((status) => {
    if (!status || typeof status !== 'object' || Array.isArray(status)) {
      return false
    }
    const type = (status as Record<string, unknown>).type
    const types = typeof type === 'string' ? [type] : Array.isArray(type) ? type : []
    return types.includes(BITSTRING_STATUS_LIST_ENTRY_TYPE)
  })
}

export function isVcdm2Credential(credential: unknown): boolean {
  return hasV2Context(getClaims(credential))
}

/** The credential as an object, or `undefined` for a JWT that cannot be parsed. */
function getClaims(credential: unknown): Record<string, unknown> | undefined {
  if (typeof credential !== 'string') {
    return credential && typeof credential === 'object' ? (credential as Record<string, unknown>) : undefined
  }
  try {
    const claims = (Jwt.fromSerializedJwt(credential).payload.additionalClaims ?? {}) as Record<string, unknown>
    return (claims.vc as Record<string, unknown> | undefined) ?? claims
  } catch {
    return undefined
  }
}

function hasV2Context(credential: unknown): boolean {
  if (!credential || typeof credential !== 'object') {
    return false
  }
  const context = (credential as Record<string, unknown>)['@context']
  const contexts = Array.isArray(context) ? context : [context]
  return contexts.includes(CREDENTIALS_V2_CONTEXT_URL)
}
