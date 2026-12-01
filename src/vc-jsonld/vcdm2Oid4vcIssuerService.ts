import type { AgentContext, JsonObject } from '@credo-ts/core'

import { ClaimFormat, JsonTransformer, W3cCredentialService, W3cV2CredentialService } from '@credo-ts/core'
import {
  OpenId4VcIssuanceSessionRepository,
  OpenId4VcIssuerModuleConfig,
  OpenId4VcIssuerRepository,
  OpenId4VcIssuerService,
} from '@credo-ts/openid4vc'
import { injectable } from 'tsyringe'

import { CREDENTIALS_V2_CONTEXT_URL } from './constants'
import { signV2Credential } from './signV2Credential'

function isVcdm2Credential(credential: JsonObject): boolean {
  const context = credential['@context']
  const contexts = Array.isArray(context) ? context : [context]
  return contexts[0] === CREDENTIALS_V2_CONTEXT_URL || typeof credential.validFrom === 'string'
}

@injectable()
export class Vcdm2OpenId4VcIssuerService extends OpenId4VcIssuerService {
  public constructor(
    w3cCredentialService: W3cCredentialService,
    w3cV2CredentialService: W3cV2CredentialService,
    openId4VcIssuerConfig: OpenId4VcIssuerModuleConfig,
    openId4VcIssuerRepository: OpenId4VcIssuerRepository,
    openId4VcIssuanceSessionRepository: OpenId4VcIssuanceSessionRepository,
  ) {
    super(
      w3cCredentialService,
      w3cV2CredentialService,
      openId4VcIssuerConfig,
      openId4VcIssuerRepository,
      openId4VcIssuanceSessionRepository,
    )
  }
}

const originalSignW3cCredential = (OpenId4VcIssuerService.prototype as any).signW3cCredential

;(Vcdm2OpenId4VcIssuerService.prototype as any).signW3cCredential = async function (
  agentContext: AgentContext,
  format: ClaimFormat,
  options: { credential: unknown; verificationMethod: string },
) {
  if (format !== ClaimFormat.LdpVc) {
    return originalSignW3cCredential.call(this, agentContext, format, options)
  }

  const credentialJson = JsonTransformer.toJSON(options.credential) as JsonObject
  if (!isVcdm2Credential(credentialJson)) {
    return originalSignW3cCredential.call(this, agentContext, format, options)
  }

  const signed = await signV2Credential(agentContext, {
    credential: credentialJson,
    verificationMethod: options.verificationMethod,
  })

  return { encoded: signed }
}
