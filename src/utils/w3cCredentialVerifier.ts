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

const BITSTRING_STATUS_LIST_ENTRY_TYPE = 'BitstringStatusListEntry'

/** The parts of an agent, or tenant agent, that verification uses. */
export type W3cVerifierAgent = Pick<Agent, 'context' | 'w3cCredentials' | 'w3cV2Credentials'>

/**
 * Verifies a W3C credential (JSON-LD or JWT, VCDM 1.1 or 2.0) outside any exchange protocol: signature, validity
 * period, `trustedIssuers` when given, and its Bitstring Status List entry.
 */
export async function verifyW3cCredential(
  agent: W3cVerifierAgent,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  { credential, ...credentialOptions }: any,
): Promise<VerifyCredentialResponse> {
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

  const status = await verifyBitstringStatus(agent.context, credential)
  const verified = signedCred.isValid && status.verified && !status.revoked

  return {
    ...signedCred,
    isValid: verified,
    verified,
    revocation: status,
  }
}

function withDisabledCredoStatusCheck(credential: unknown, options: Record<string, unknown>): Record<string, unknown> {
  if ('verifyCredentialStatus' in options || !hasBitstringStatusEntry(credential)) {
    return options
  }
  return { ...options, verifyCredentialStatus: false }
}

function hasBitstringStatusEntry(credential: unknown): boolean {
  let claims: Record<string, unknown> | undefined

  if (typeof credential === 'string') {
    try {
      const additionalClaims = (Jwt.fromSerializedJwt(credential).payload.additionalClaims ?? {}) as Record<
        string,
        unknown
      >
      claims = (additionalClaims.vc as Record<string, unknown> | undefined) ?? additionalClaims
    } catch {
      return false
    }
  } else if (credential && typeof credential === 'object') {
    claims = credential as Record<string, unknown>
  }

  const raw = claims?.credentialStatus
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

function isVcdm2Credential(credential: unknown): boolean {
  if (typeof credential === 'string') {
    try {
      const claims = (Jwt.fromSerializedJwt(credential).payload.additionalClaims ?? {}) as Record<string, unknown>
      const vc = claims.vc as Record<string, unknown> | undefined
      return hasV2Context(vc ?? claims)
    } catch {
      return false
    }
  }

  return hasV2Context(credential)
}

function hasV2Context(credential: unknown): boolean {
  if (!credential || typeof credential !== 'object') {
    return false
  }
  const context = (credential as Record<string, unknown>)['@context']
  const contexts = Array.isArray(context) ? context : [context]
  return contexts.includes(CREDENTIALS_V2_CONTEXT_URL)
}
