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
    signedCred = withCheckedValidityPeriod(agent, credential, signedCred)
  } else if (isV2) {
    if (credentialOptions.trustedIssuers !== undefined) {
      throw new BadRequestError('"trustedIssuers" is not supported for VCDM 2.0 JSON-LD credentials.')
    }
    signedCred = await verifyV2Credential(agent.context, { credential, ...credentialOptions })
    signedCred = withCheckedValidityPeriod(agent, credential, signedCred)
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

/**
 * Adds the validity period of a VCDM 2.0 JSON-LD credential to its result. Credo does not check it for a Data Integrity
 * proof, and the legacy suites accept a date that does not exist.
 */
function withCheckedValidityPeriod<T extends { isValid: boolean }>(
  agent: W3cVerifierAgent,
  credential: Record<string, unknown>,
  result: T,
): T {
  if (!result.isValid) return result
  const message = getValidityPeriodError(credential, agent.context.config.validitySkewSeconds * 1000)
  return message ? { ...result, isValid: false, error: { message } } : result
}

function getValidityPeriodError(
  { validFrom, validUntil }: Record<string, unknown>,
  clockSkewMs: number,
): string | undefined {
  const from = validFrom === undefined ? -Infinity : parseDateTime(validFrom)
  const until = validUntil === undefined ? Infinity : parseDateTime(validUntil)
  if (Number.isNaN(from)) return `validFrom '${String(validFrom)}' is not a valid date`
  if (Number.isNaN(until)) return `validUntil '${String(validUntil)}' is not a valid date`
  // Checked without the clock skew, which would let a short reversed period pass
  if (from > until) return 'Credential validFrom is after validUntil'
  if (from > Date.now() + clockSkewMs) return `Credential is not valid before ${String(validFrom)}`
  if (until < Date.now() - clockSkewMs) return `Credential expired on ${String(validUntil)}`
  return undefined
}

/** A date-time in milliseconds, or `NaN`, also for a day that does not exist: `Date.parse` moves February 30 to March. */
function parseDateTime(value: unknown): number {
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})T/i.exec(String(value)) ?? []
  const daysInMonth = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()
  return Number(day) <= daysInMonth ? Date.parse(String(value)) : NaN
}

/** A `credentialStatus` entry that was not checked must not look like one that was checked and is not revoked. */
function requireCheckedStatus(
  credential: unknown,
  status: BitstringStatusVerificationResult,
  verifyCredentialStatus: unknown,
): BitstringStatusVerificationResult {
  if (verifyCredentialStatus === false || !getClaims(credential)?.credentialStatus) return status
  if (status.revoked || !status.verified) return status
  if (status.checked && getStatusEntries(credential).every(isBitstringStatusEntry)) return status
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
  return getStatusEntries(credential).some(isBitstringStatusEntry)
}

function getStatusEntries(credential: unknown): unknown[] {
  return [getClaims(credential)?.credentialStatus].flat()
}

function isBitstringStatusEntry(entry: unknown): boolean {
  return [(entry as { type?: unknown } | null | undefined)?.type].flat().includes(BITSTRING_STATUS_LIST_ENTRY_TYPE)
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
