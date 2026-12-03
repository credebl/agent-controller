import type { AgentContext, JsonObject } from '@credo-ts/core'

import { CredoError, GenericRecord, asArray } from '@credo-ts/core'
import { OpenId4VciHolderService } from '@credo-ts/openid4vc'

import { LDP_VC_V2_RECORD_TAG, hasDataIntegrityProof, isVcdm2JsonLdCredential } from './ldpV2Record'
import { getExpandedTypes } from './v2Presentation'
import { verifyV2Credential } from './verifyV2Credential'

type HandleCredentialResponse = (
  agentContext: AgentContext,
  credentialResponse: unknown,
  options: { format: string; credentialConfigurationId: string; credentialConfiguration: unknown },
) => Promise<unknown>

let installed = false

/**
 * A generic record shaped enough like Credo's credential records for the OID4VCI holder, which logs
 * `firstCredential` and counts `credentialInstances` of what the response handler returns.
 */
class LdpVcV2Record extends GenericRecord {
  public get credentialInstances() {
    return (this.content.credentials as JsonObject[]).map((credential) => ({ credential }))
  }

  public get firstCredential() {
    return (this.content.credentials as JsonObject[])[0]
  }
}

/** The credentials in an OID4VCI credential response, whether sent as `credentials[].credential` or `credential`. */
function getResponseCredentials(credentialResponse: any): unknown[] {
  if (Array.isArray(credentialResponse?.credentials)) {
    return credentialResponse.credentials.map((entry: any) =>
      entry && typeof entry === 'object' && 'credential' in entry ? entry.credential : entry,
    )
  }
  return credentialResponse?.credential === undefined ? [] : [credentialResponse.credential]
}

/**
 * Credo's OID4VCI holder parses every received `ldp_vc` as a VCDM 1.1 credential, and its VCDM 2.0 record only
 * accepts `DataIntegrityProof` proofs, so a VCDM 2.0 JSON-LD credential (e.g. an `Ed25519Signature2018` proof) cannot
 * be received. Verify those with the Data Integrity verifier in this repo and hand back a generic record instead.
 */
export function installOpenId4VciV2LdpHolder(): void {
  if (installed) return
  installed = true

  const prototype = OpenId4VciHolderService.prototype as unknown as {
    handleCredentialResponse: HandleCredentialResponse
  }
  const original = prototype.handleCredentialResponse

  prototype.handleCredentialResponse = async function (this: unknown, agentContext, credentialResponse, options) {
    const credentials = getResponseCredentials(credentialResponse)
    if (
      options.format !== 'ldp_vc' ||
      credentials.length === 0 ||
      !credentials.every((credential) => isVcdm2JsonLdCredential(credential) && !hasDataIntegrityProof(credential))
    ) {
      return original.call(this, agentContext, credentialResponse, options)
    }

    const results = await Promise.all(
      (credentials as JsonObject[]).map((credential) => verifyV2Credential(agentContext, { credential })),
    )
    const invalid = results.find((result) => !result.isValid)
    if (invalid) {
      throw new CredoError(`Failed to validate credential, error = ${invalid.error?.message ?? 'invalid proof'}`)
    }

    const first = credentials[0] as JsonObject
    return {
      record: new LdpVcV2Record({
        content: { format: 'ldp_vc', vcdm: '2.0', credentials: credentials as JsonObject[] },
        tags: {
          [LDP_VC_V2_RECORD_TAG]: 'true',
          expandedTypes: await getExpandedTypes(agentContext, first),
          types: asArray(first.type).filter((type): type is string => typeof type === 'string'),
        },
      }),
      notificationId: (credentialResponse as { notification_id?: string }).notification_id,
      credentialConfigurationId: options.credentialConfigurationId,
      credentialConfiguration: options.credentialConfiguration,
    }
  }
}
