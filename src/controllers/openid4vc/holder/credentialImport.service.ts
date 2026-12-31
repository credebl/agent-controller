import type { ImportCredentialBody, ImportCredentialResponse, ImportedCredentialFormat } from '../types/holder.types'
import type { BaseRecordAny, JsonObject } from '@credo-ts/core'
import type { Request as Req } from 'express'

import {
  JsonTransformer,
  SdJwtVcRecord,
  W3cCredentialRecord,
  W3cJsonLdVerifiableCredential,
  W3cJwtVerifiableCredential,
  W3cV2CredentialRecord,
  W3cV2DataIntegrityVerifiableCredential,
} from '@credo-ts/core'

import { BadRequestError, BaseError } from '../../../errors/errors'
import { isSdJwtCredential, verifySdJwtVcCredential } from '../../../utils/sdJwtVcVerifier'
import { isVcdm2Credential, verifyW3cCredential } from '../../../utils/w3cCredentialVerifier'
import { getVcdm2SubjectIds, hasDataIntegrityProof, isVcdm2JsonLdCredential } from '../../../vc-jsonld/ldpV2Record'
import { ldpVcV2RecordProps } from '../../../vc-jsonld/v2Presentation'

import { holderService } from './holder.service'
import { resolveSdJwtHolderBinding, resolveSubjectHolderBinding } from './importedCredentialBinding'

/** A compact JWT: three base64url parts. An mdoc has no dots, and an SD-JWT VC has a `~`. */
const COMPACT_JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/

/**
 * Stores credentials that reached the holder outside OID4VCI and DIDComm. Each one is verified first, and must be
 * presentable: bound to a key of this wallet, or not bound to a holder at all.
 */
export class CredentialImportService {
  public async importCredential(agentReq: Req, body: ImportCredentialBody): Promise<ImportCredentialResponse> {
    const { credential } = body
    if (isSdJwtCredential(credential)) return await this.importSdJwtVc(agentReq, credential, body)
    if (typeof credential === 'string' && COMPACT_JWT.test(credential)) {
      return await this.importJwtVc(agentReq, credential, body)
    }
    if (credential && typeof credential === 'object' && !Array.isArray(credential)) {
      return await this.importJsonLd(agentReq, credential as JsonObject, body)
    }
    throw new BadRequestError(
      '"credential" must be a compact SD-JWT VC string, a W3C JWT credential string, or a W3C JSON-LD credential ' +
        'object with a "proof".',
    )
  }

  private async importSdJwtVc(agentReq: Req, credential: string, { trustedIssuers, tags }: ImportCredentialBody) {
    const { agent } = agentReq
    // A KB-JWT belongs to one presentation; the wallet adds its own when it presents the credential
    if (!credential.endsWith('~')) {
      throw new BadRequestError(
        'The SD-JWT VC has a key binding JWT. Import the credential as issued, ending with "~".',
      )
    }

    const result = await verifySdJwtVcCredential(agent.context, agent.sdJwtVc, { credential, trustedIssuers })
    if (!result.isValid) throw invalidCredential(result.error)

    const { holder, payload } = agent.sdJwtVc.fromCompact(credential)
    // Credo only checks that `vct` is present, but stores and matches credentials by it as text
    if (typeof payload.vct !== 'string' || payload.vct.length === 0) {
      throw invalidCredential("'vct' must be a non-empty string")
    }
    const { binding, kmsKeyId } = await resolveSdJwtHolderBinding(agent.context, holder)
    const record = new SdJwtVcRecord({ credentialInstances: [{ compactSdJwtVc: credential, kmsKeyId }] })
    this.applyTags(record, tags)
    return toResponse(await agent.sdJwtVc.store({ record }), 'dc+sd-jwt', binding)
  }

  private async importJwtVc(agentReq: Req, credential: string, { trustedIssuers, tags }: ImportCredentialBody) {
    const { agent } = agentReq
    if (isVcdm2Credential(credential)) {
      throw new BadRequestError(
        'W3C VCDM 2.0 JWT credentials (vc+jwt) are not supported, because a DCQL query cannot request them',
      )
    }
    await this.assertValidW3c(agentReq, credential, trustedIssuers)

    const parsed = W3cJwtVerifiableCredential.fromSerializedJwt(credential)
    const binding = await resolveSubjectHolderBinding(agent.context, parsed.credentialSubjectIds)
    const record = W3cCredentialRecord.fromCredential(parsed)
    this.applyTags(record, tags)
    return toResponse(await agent.w3cCredentials.store({ record }), 'jwt_vc_json', binding)
  }

  private async importJsonLd(agentReq: Req, credential: JsonObject, { trustedIssuers, tags }: ImportCredentialBody) {
    const { agent } = agentReq
    await this.assertValidW3c(agentReq, credential, trustedIssuers)

    if (!isVcdm2JsonLdCredential(credential)) {
      const parsed = W3cJsonLdVerifiableCredential.fromJson(credential)
      const binding = await resolveSubjectHolderBinding(agent.context, parsed.credentialSubjectIds, {
        requireEd25519: true,
      })
      const record = W3cCredentialRecord.fromCredential(parsed)
      this.applyTags(record, tags)
      return toResponse(await agent.w3cCredentials.store({ record }), 'ldp_vc', binding)
    }

    const [subjectIds] = getVcdm2SubjectIds([credential])
    const binding = await resolveSubjectHolderBinding(agent.context, subjectIds, { requireEd25519: true })
    if (hasDataIntegrityProof(credential)) {
      const record = W3cV2CredentialRecord.fromCredential(
        W3cV2DataIntegrityVerifiableCredential.fromObject({ ...credential, proof: credential.proof }),
      )
      this.applyTags(record, tags)
      return toResponse(await agent.w3cV2Credentials.store({ record }), 'ldp_vc', binding)
    }

    // Credo has no record type for VCDM 2.0 credentials with a legacy Ed25519 proof
    const props = await ldpVcV2RecordProps(agent.context, [credential])
    const record = await agent.genericRecords.save({
      content: props.content,
      tags: { ...holderService.sanitizeTags(tags), ...props.tags },
    })
    return toResponse(record, 'ldp_vc', binding)
  }

  private async assertValidW3c(
    agentReq: Req,
    credential: JsonObject | string,
    trustedIssuers: ImportCredentialBody['trustedIssuers'],
  ) {
    let result
    try {
      result = await verifyW3cCredential(agentReq.agent, {
        credential,
        ...(trustedIssuers === undefined ? {} : { trustedIssuers }),
      })
    } catch (error) {
      if (error instanceof BaseError) throw error
      // Credo throws, rather than returning a result, for a credential it cannot parse
      throw invalidCredential((error as Error).message)
    }

    const { revocation, error, validations } = result
    if (!result.isValid) {
      throw invalidCredential(
        revocation.revoked
          ? 'it is revoked'
          : (revocation.error ?? (error as Error | undefined)?.message ?? getValidationError(validations)),
      )
    }
  }

  private applyTags(record: BaseRecordAny, tags: ImportCredentialBody['tags']) {
    const sanitized = holderService.sanitizeTags(tags)
    if (sanitized) record.setTags(sanitized)
  }
}

/** Credo reports a check that failed under `validations`, e.g. an expired JWT credential under `dataModel`. */
function getValidationError(validations: unknown): string | undefined {
  const results = Object.values((validations ?? {}) as Record<string, { isValid?: boolean; error?: Error } | undefined>)
  return results.find((validation) => validation?.isValid === false && validation.error)?.error?.message
}

function invalidCredential(reason: string | undefined) {
  return new BadRequestError(`The credential was not imported, verification failed: ${reason ?? 'invalid proof'}`)
}

function toResponse(
  record: BaseRecordAny,
  format: ImportedCredentialFormat,
  holderBinding: ImportCredentialResponse['holderBinding'],
): ImportCredentialResponse {
  return { id: record.id, format, holderBinding, record: JsonTransformer.toJSON(record) }
}

export const credentialImportService = new CredentialImportService()
