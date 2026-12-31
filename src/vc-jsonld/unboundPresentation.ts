import type { AgentContext, JsonObject } from '@credo-ts/core'

import { DcqlError, DcqlService } from '@credo-ts/core'

type AnyFn = (...args: any[]) => any
type UnboundPresentation = { presentation: unknown; encoded: string | JsonObject }

/** Whether a DCQL match is an SD-JWT VC without a `cnf` claim, so there is no key to sign a KB-JWT with. */
function isUnboundSdJwt({ claimFormat, credentialRecord }: any): boolean {
  return claimFormat === 'dc+sd-jwt' && credentialRecord.firstCredential.holder === undefined
}

/**
 * The W3C credential of a DCQL match when it names no subject id, so no holder can sign a presentation of it.
 * `encoded` is what the verifier receives.
 */
function getUnboundW3cCredential({ claimFormat, credentialRecord }: any): UnboundPresentation | undefined {
  if (claimFormat === 'jwt_vc') {
    const { firstCredential } = credentialRecord
    if (firstCredential.credentialSubjectIds.length > 0) return undefined
    return { presentation: firstCredential, encoded: firstCredential.serializedJwt }
  }
  if (claimFormat === 'ldp_vc') {
    const { credentialSubjectIds, jsonCredential } = credentialRecord.firstCredential
    return credentialSubjectIds.length === 0 ? { presentation: jsonCredential, encoded: jsonCredential } : undefined
  }
  if (claimFormat === 'di_vc') {
    const { resolvedCredential, securedCredential } = credentialRecord.firstCredential
    if (resolvedCredential.credentialSubjectIds.length > 0) return undefined
    return { presentation: securedCredential, encoded: securedCredential }
  }
  return undefined
}

let installed = false

/**
 * Lets the OID4VP holder present credentials without holder binding (OpenID4VP 1.0, section 5.3). Credo always signs
 * a holder proof and fails when a credential has no holder key. Here such an SD-JWT VC is returned without a KB-JWT,
 * and such a `jwt_vc_json` or `ldp_vc` as the credential itself instead of a presentation (appendices B.1 and B.3).
 *
 * Only a query with `require_cryptographic_holder_binding: false` can get one: DCQL matching never offers a credential
 * without holder binding for any other query. Credentials with holder binding go to Credo unchanged.
 */
export function installUnboundPresentations(): void {
  if (installed) return
  installed = true

  const dcql = DcqlService.prototype as unknown as Record<string, AnyFn>
  const createPresentation = dcql.createPresentation

  dcql.createPresentation = async function (this: any, agentContext: AgentContext, options: any) {
    const bound: Record<string, any[]> = {}
    const unbound: Array<UnboundPresentation & { queryId: string }> = []

    for (const [queryId, matches] of Object.entries<any[]>(options.credentialQueryToCredential)) {
      for (const match of matches) {
        const w3cCredential = getUnboundW3cCredential(match)
        if (w3cCredential) {
          unbound.push({ queryId, ...w3cCredential })
        } else if (isUnboundSdJwt(match)) {
          // Transaction data is authorized by the KB-JWT, which this credential cannot have
          if (match.additionalPayload) {
            throw new DcqlError(`Credential for query '${queryId}' has no holder key to sign the transaction data with`)
          }
          const compact = match.credentialRecord.encoded
          const sdJwtVcApi = this.getSdJwtVcApi(agentContext)
          const encoded = await sdJwtVcApi.present({
            sdJwtVc: compact,
            presentationFrame: this.getPresentationFrame(compact, match),
          })
          unbound.push({ queryId, encoded, presentation: sdJwtVcApi.fromCompact(encoded) })
        } else {
          bound[queryId] ??= []
          bound[queryId].push(match)
        }
      }
    }
    if (unbound.length === 0) return createPresentation.call(this, agentContext, options)

    const result = Object.keys(bound).length
      ? await createPresentation.call(this, agentContext, { ...options, credentialQueryToCredential: bound })
      : { dcqlPresentation: {}, encodedDcqlPresentation: {} }

    for (const { queryId, encoded, presentation } of unbound) {
      result.dcqlPresentation[queryId] ??= []
      result.dcqlPresentation[queryId].push(presentation)
      result.encodedDcqlPresentation[queryId] ??= []
      result.encodedDcqlPresentation[queryId].push(encoded)
    }
    return result
  }
}
