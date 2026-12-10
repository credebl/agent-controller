import type { AgentContext, JsonObject, GenericRecord } from '@credo-ts/core'

import { ClaimFormat, DcqlService, GenericRecordsApi, asArray } from '@credo-ts/core'
import { OpenId4VpVerifierService } from '@credo-ts/openid4vc'

import { LDP_VC_V2_RECORD_TAG } from './ldpV2Record'
import { getExpandedTypes, isVcdm2Presentation, signV2Presentation, verifyV2Presentation } from './v2Presentation'

type AnyFn = (...args: any[]) => any
type VerifyW3cCredentialStatus = (
  agentContext: AgentContext,
  options: { presentation: unknown; format: string; verificationSession: unknown },
) => Promise<{ verified: boolean; reason?: string }>

function subjectIdsOf(credential: JsonObject): string[] {
  return asArray(credential.credentialSubject)
    .map((subject) => (subject as { id?: unknown } | undefined)?.id)
    .filter((id): id is string => typeof id === 'string')
}

/**
 * An in-memory stand-in for Credo's `W3cCredentialRecord` that wraps a stored VCDM 2.0 `ldp_vc` credential, so
 * Credo's DCQL matching treats it like any other `ldp_vc` credential. Credo's own record cannot parse these.
 */
export class LdpVcV2DcqlRecord {
  public readonly type = 'W3cCredentialRecord'
  public readonly multiInstanceState = 'SingleInstanceUnused'
  public readonly firstCredential: {
    claimFormat: 'ldp_vc'
    jsonCredential: JsonObject
    credentialSubjectIds: string[]
  }

  public constructor(private readonly record: GenericRecord) {
    const jsonCredential = (record.content.credentials as JsonObject[])[0]
    this.firstCredential = {
      claimFormat: 'ldp_vc',
      jsonCredential,
      credentialSubjectIds: subjectIdsOf(jsonCredential),
    }
  }

  public get id() {
    return this.record.id
  }

  public get credentialInstances() {
    return (this.record.content.credentials as JsonObject[]).map((credential) => ({ credential }))
  }

  public getTags() {
    return { ...this.record.getTags(), claimFormat: 'ldp_vc' }
  }

  public get credential(): JsonObject {
    return this.firstCredential.jsonCredential
  }
}

/** What Credo's DCQL code expects of a verified `ldp_vp`, for a VCDM 2.0 presentation it cannot parse itself. */
export class LdpVpV2 {
  public readonly claimFormat = 'ldp_vp'
  public readonly isVcdm2 = true
  public readonly verifiableCredential: Array<{
    claimFormat: 'ldp_vc'
    jsonCredential: JsonObject
    credentialSubjectIds: string[]
  }>

  public constructor(public readonly presentation: JsonObject) {
    this.verifiableCredential = (asArray(presentation.verifiableCredential) as JsonObject[]).map((credential) => ({
      claimFormat: 'ldp_vc',
      jsonCredential: credential,
      credentialSubjectIds: subjectIdsOf(credential),
    }))
  }

  public get encoded() {
    return this.presentation
  }

  public toJSON() {
    return this.presentation
  }
}

/** Splits DCQL matches into the VCDM 2.0 records handled here (`ours`) and everything Credo handles (`others`). */
function splitByRecordKind(credentialQueryToCredential: Record<string, any[]>) {
  const others: Record<string, any[]> = {}
  const ours: Record<string, LdpVcV2DcqlRecord[]> = {}
  for (const [queryId, matches] of Object.entries(credentialQueryToCredential)) {
    for (const match of matches) {
      if (match.credentialRecord instanceof LdpVcV2DcqlRecord) {
        ours[queryId] ??= []
        ours[queryId].push(match.credentialRecord)
      } else {
        others[queryId] ??= []
        others[queryId].push(match)
      }
    }
  }
  return { ours, others }
}

let installed = false

/**
 * Lets Credo's OID4VP DCQL flow match, present and verify VCDM 2.0 `ldp_vc` credentials. Credo only knows how to
 * handle VCDM 1.1 JSON-LD credentials there, so the pieces that touch them are wrapped:
 * - holder: DCQL credential lookup (adds the stored VCDM 2.0 credentials) and presentation creation;
 * - verifier: presentation decoding and verification, plus the DCQL claim extraction for a verified presentation.
 * Everything that is not a VCDM 2.0 `ldp_vc` goes to Credo unchanged.
 */
export function installOpenId4VpV2Ldp(): void {
  if (installed) return
  installed = true

  const dcql = DcqlService.prototype as unknown as Record<string, AnyFn>
  const verifier = OpenId4VpVerifierService.prototype as unknown as Record<string, AnyFn>

  const queryCredentials = dcql.queryCredentialsForDcqlQuery
  dcql.queryCredentialsForDcqlQuery = async function (this: unknown, agentContext: AgentContext, dcqlQuery: any) {
    const records: unknown[] = await queryCredentials.call(this, agentContext, dcqlQuery)
    const typeValues = (dcqlQuery.credentials as any[]).flatMap((query) =>
      query.format === 'ldp_vc' ? (query.meta?.type_values as string[][]) : [],
    )
    if (typeValues.length === 0) return records

    const stored = await agentContext.dependencyManager
      .resolve(GenericRecordsApi)
      .findAllByQuery({ [LDP_VC_V2_RECORD_TAG]: 'true' })
    const matching = await Promise.all(
      stored.map(async (record) => {
        // Credentials received before the expanded types were tagged get them computed here
        const tagged = record.getTags().expandedTypes
        const expanded = Array.isArray(tagged)
          ? tagged
          : await getExpandedTypes(agentContext, (record.content.credentials as JsonObject[])[0])
        return typeValues.some((values) => values.every((value) => expanded.includes(value))) ? record : undefined
      }),
    )
    return [
      ...records,
      ...matching.filter((record): record is GenericRecord => !!record).map((record) => new LdpVcV2DcqlRecord(record)),
    ]
  }

  const createPresentation = dcql.createPresentation
  dcql.createPresentation = async function (this: any, agentContext: AgentContext, options: any) {
    const { ours, others } = splitByRecordKind(options.credentialQueryToCredential)
    if (Object.keys(ours).length === 0) return createPresentation.call(this, agentContext, options)

    const result = Object.keys(others).length
      ? await createPresentation.call(this, agentContext, { ...options, credentialQueryToCredential: others })
      : { dcqlPresentation: {}, encodedDcqlPresentation: {} }

    const pairs = Object.entries(ours).flatMap(([queryId, records]) => records.map((record) => ({ queryId, record })))
    const signedPresentations = await Promise.all(
      pairs.map(async ({ record }) => {
        const subjectId = record.firstCredential.credentialSubjectIds[0]
        if (!subjectId) throw new Error('Cannot create presentation for credentials without subject id')
        const verificationMethod = await this.getVerificationMethodForSubjectId(agentContext, subjectId)
        return signV2Presentation(agentContext, {
          credentials: [record.credential],
          verificationMethod: verificationMethod.id,
          challenge: options.challenge,
          domain: options.domain,
        })
      }),
    )
    pairs.forEach(({ queryId }, index) => {
      const signed = signedPresentations[index]
      result.dcqlPresentation[queryId] ??= []
      result.dcqlPresentation[queryId].push(new LdpVpV2(signed))
      result.encodedDcqlPresentation[queryId] ??= []
      result.encodedDcqlPresentation[queryId].push(signed)
    })
    return result
  }

  const getRepresentation = dcql.getDcqlCredentialRepresentation
  dcql.getDcqlCredentialRepresentation = async function (
    this: unknown,
    agentContext: AgentContext,
    presentation: any,
    queryCredential: unknown,
  ) {
    if (!(presentation instanceof LdpVpV2)) {
      return getRepresentation.call(this, agentContext, presentation, queryCredential)
    }
    const credential = presentation.verifiableCredential[0]
    return {
      cryptographic_holder_binding: credential.credentialSubjectIds.length > 0,
      credential_format: 'ldp_vc',
      authority: undefined,
      claims: credential.jsonCredential,
      type: await getExpandedTypes(agentContext, credential.jsonCredential),
    }
  }

  const decodePresentation = verifier.decodePresentation
  verifier.decodePresentation = function (this: unknown, agentContext: AgentContext, options: any) {
    if (options.format === ClaimFormat.LdpVp && isVcdm2Presentation(options.presentation)) {
      return new LdpVpV2(options.presentation)
    }
    return decodePresentation.call(this, agentContext, options)
  }

  const verifyPresentation = verifier.verifyPresentation
  verifier.verifyPresentation = async function (
    this: { config?: { verifyW3cCredentialStatus?: VerifyW3cCredentialStatus } },
    agentContext: AgentContext,
    options: any,
  ) {
    if (options.format !== ClaimFormat.LdpVp || !isVcdm2Presentation(options.presentation)) {
      return verifyPresentation.call(this, agentContext, options)
    }
    const result = await verifyV2Presentation(agentContext, {
      presentation: options.presentation,
      challenge: options.nonce,
      domain: options.audience,
    })
    if (!result.isValid) {
      const detail = result.error ? ` ${result.error.message}` : ''
      return {
        verified: false,
        reason: `Error occurred during verification of presentation.${detail}`,
        cause: result.error,
      }
    }
    const presentation = new LdpVpV2(options.presentation)

    // Credo runs the verifier's verifyW3cCredentialStatus hook after verifying an ldp_vp; this replacement
    // skips Credo's verification, so it has to run the hook too, or revoked VCDM 2.0 credentials would pass.
    const verifyStatus = this.config?.verifyW3cCredentialStatus
    if (verifyStatus) {
      const status = await verifyStatus(agentContext, {
        presentation,
        format: options.format,
        verificationSession: options.verificationSession,
      })
      if (!status.verified) {
        return {
          verified: false,
          reason: `Credential status check failed.${status.reason ? ` ${status.reason}` : ''}`,
        }
      }
    }
    return { verified: true, presentation }
  }
}
