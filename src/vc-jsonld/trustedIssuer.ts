import type { AgentContext, JsonObject, W3cJsonLdVerifiableCredential } from '@credo-ts/core'

import { TrustedIssuerContext, asArray } from '@credo-ts/core'

/**
 * Applies the agent's trusted-issuer policy (`getTrustedIssuersForVerification`) to the DID signers of a VCDM 2.0
 * JSON-LD credential. Credo does this for the credentials it verifies itself; VCDM 2.0 JSON-LD is verified by the
 * controller, so it has to ask explicitly. Returns the error when a signer is not trusted.
 */
export async function checkV2CredentialIssuerTrust(
  agentContext: AgentContext,
  credential: JsonObject,
): Promise<Error | undefined> {
  const proofs = asArray(credential.proof) as Array<{ verificationMethod?: unknown }>

  try {
    for (const proof of proofs) {
      if (typeof proof.verificationMethod !== 'string') {
        throw new Error('Credential proof has no verificationMethod to check against the trusted issuers')
      }
      await TrustedIssuerContext.ensureTrustedSigner(agentContext, {
        signer: { method: 'did', didUrl: proof.verificationMethod },
        // The trusted-issuer hook only needs the verification type; Credo has no class for VCDM 2.0 JSON-LD credentials.
        verification: { type: 'credential', credential: credential as unknown as W3cJsonLdVerifiableCredential },
      })
    }
    return undefined
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}
