import type { AgentContext, JsonObject } from '@credo-ts/core'

import { verifyBitstringStatus, type BitstringStatusVerificationResult } from './bitstringStatusVerifier'

/** The credential entries of a presentation, in whatever form its class or JSON holds them. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function presentationEntries(presentation: any): unknown[] {
  const raw =
    presentation?.verifiableCredential ??
    presentation?.presentation?.verifiableCredential ??
    // W3cV2DataIntegrityVerifiablePresentation (VCDM 2.0 ldp_vc) keeps the signed JSON here
    presentation?.securedPresentation?.verifiableCredential ??
    // W3cV2JwtVerifiablePresentation and W3cV2SdJwtVerifiablePresentation (VCDM 2.0 vp+jwt and vp+sd-jwt)
    presentation?.resolvedPresentation?.verifiableCredential ??
    presentation?.toJson?.()?.verifiableCredential

  if (Array.isArray(raw)) return raw
  return raw ? [raw] : []
}

/** An EnvelopedVerifiableCredential in plain JSON: its status is inside the envelope, so it is not readable here. */
function isEnvelope(credential: { type?: unknown }): boolean {
  return [credential.type].flat().includes('EnvelopedVerifiableCredential')
}

/**
 * The W3C credentials inside a presentation, as JSON or a compact JWT: whatever form
 * `verifyBitstringStatus` reads. Handles credo's presentation classes and plain JSON.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractPresentationCredentials(presentation: any): Array<JsonObject | string> {
  return (
    presentationEntries(presentation)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((credential: any) => {
        if (typeof credential === 'string') {
          return credential
        }
        // W3cV2EnvelopedVerifiableCredential wraps a vc+jwt, read from its signed payload, or a vc+sd-jwt, whose
        // resolvedCredential has the disclosed claims filled in
        const enveloped = credential?.envelopedCredential
        if (enveloped) {
          return enveloped.claimFormat === 'vc+jwt'
            ? (enveloped.encoded as string)
            : (enveloped.resolvedCredential?.toJSON() as JsonObject | undefined)
        }
        if (typeof credential?.serializedJwt === 'string') {
          return credential.serializedJwt
        }
        if (typeof credential?.encoded === 'string') {
          return credential.encoded
        }
        // LdpVpV2 (src/vc-jsonld/oid4vpV2.ts) wraps each VCDM 2.0 ldp_vc credential as { jsonCredential }
        if (credential?.jsonCredential && typeof credential.jsonCredential === 'object') {
          return credential.jsonCredential as JsonObject
        }
        if (typeof credential?.toJson === 'function') {
          return credential.toJson() as JsonObject
        }
        return credential && typeof credential === 'object' && !isEnvelope(credential)
          ? (credential as JsonObject)
          : undefined
      })
      .filter((credential: JsonObject | string | undefined): credential is JsonObject | string => Boolean(credential))
  )
}

function describeFailure(result: BitstringStatusVerificationResult): string {
  const where =
    result.statusListUri !== undefined ? ` (list ${result.statusListUri}, index ${result.statusListIndex})` : ''
  if (!result.verified) {
    return `Credential status could not be checked${where}: ${result.error ?? 'unknown error'}`
  }
  return `Credential status is ${result.statusPurpose ?? 'revocation'}${where}`
}

/**
 * The OID4VP verifier's `verifyW3cCredentialStatus` hook: reads the Bitstring Status List of every
 * credential in the presentation. A set bit fails the presentation, and so does a list that cannot be
 * fetched or verified: a verifier cannot accept a status it could not read. A credential without a
 * BitstringStatusListEntry passes. A presentation whose credentials cannot all be read here fails, so a
 * format this code does not know is never accepted without its status being checked.
 */
export async function verifyW3cPresentationStatus(
  agentContext: AgentContext,
  { presentation }: { presentation: unknown },
): Promise<{ verified: boolean; reason?: string }> {
  const credentials = extractPresentationCredentials(presentation)
  if (credentials.length === 0 || credentials.length !== presentationEntries(presentation).length) {
    const reason =
      'Credential status could not be checked: the presentation has no credential, or one that is unreadable'
    agentContext.config.logger.info(`[OID4VP] ${reason}`)
    return { verified: false, reason }
  }
  const results = await Promise.all(credentials.map((credential) => verifyBitstringStatus(agentContext, credential)))

  const failed = results.find((result) => !result.verified || result.revoked)
  if (failed) {
    const reason = describeFailure(failed)
    agentContext.config.logger.info(`[OID4VP] ${reason}`)
    return { verified: false, reason }
  }
  return { verified: true }
}
