import type { AgentContext } from '@credo-ts/core'

import { ClaimFormat, JsonTransformer, W3cV2Credential } from '@credo-ts/core'
import { OpenId4VcIssuerService } from '@credo-ts/openid4vc'

import { signV2Credential } from './signV2Credential'

type SignW3cCredential = (
  agentContext: AgentContext,
  format: ClaimFormat,
  options: { credential: unknown; verificationMethod: string },
) => Promise<{ encoded: unknown }>

let installed = false

/**
 * Credo's OID4VCI issuer signs every `ldp_vc` credential with the VCDM 1.1 `W3cCredentialService`, which rejects
 * a credential carrying the `https://www.w3.org/ns/credentials/v2` context. Route VCDM 2.0 `ldp_vc` credentials to
 * the Data Integrity signer in this repo instead; everything else keeps going through Credo.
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

    const credential = JsonTransformer.toJSON(options.credential)
    // The VCDM 1.1 `issuanceDate` is only kept for JWT signer compatibility and is not defined by the v2 context
    delete credential.issuanceDate
    const encoded = await signV2Credential(agentContext, {
      credential,
      verificationMethod: options.verificationMethod,
    })
    return { encoded }
  }
}
