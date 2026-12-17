import type { AgentContext } from '@credo-ts/core'

import { ClaimFormat, JsonTransformer, W3cV2Credential } from '@credo-ts/core'
import { OpenId4VcIssuerService } from '@credo-ts/openid4vc'

import { isLegacyV2ProofType } from './constants'
import { signV2Credential } from './signV2Credential'

type SignW3cCredential = (
  agentContext: AgentContext,
  format: ClaimFormat,
  options: { credential: unknown; verificationMethod: string; proofType?: unknown },
) => Promise<{ encoded: unknown }>

let installed = false

/**
 * Credo's OID4VCI issuer signs an `ldp_vc` credential with the VCDM 1.1 `W3cCredentialService`, which rejects the
 * `https://www.w3.org/ns/credentials/v2` context. A VCDM 2.0 `ldp_vc` credential whose offer asks for a legacy Ed25519
 * suite (`Ed25519Signature2018` / `Ed25519Signature2020`) reaches it as a `W3cV2Credential` with that `proofType`
 * (see `handleW3cCredentialFormat`), and is signed here by `signV2Credential` instead. Data Integrity credentials
 * (`eddsa-jcs-2022`) use Credo's `di_vc` signing and never get here; everything else keeps going through Credo.
 */
export function installOpenId4VciV2LdpSigning(): void {
  if (installed) return
  installed = true

  const prototype = OpenId4VcIssuerService.prototype as unknown as { signW3cCredential: SignW3cCredential }
  const original = prototype.signW3cCredential

  prototype.signW3cCredential = async function (this: unknown, agentContext, format, options) {
    if (format !== ClaimFormat.LdpVc || !(options.credential instanceof W3cV2Credential)) {
      return original.call(this, agentContext, format, options)
    }
    if (!isLegacyV2ProofType(options.proofType)) {
      throw new Error(
        `A VCDM 2.0 ldp_vc credential signed with a linked data signature needs proofType Ed25519Signature2018 or Ed25519Signature2020, got '${String(options.proofType)}'`,
      )
    }

    const encoded = await signV2Credential(agentContext, {
      credential: JsonTransformer.toJSON(options.credential),
      verificationMethod: options.verificationMethod,
      proofType: options.proofType,
    })
    return { encoded }
  }
}
