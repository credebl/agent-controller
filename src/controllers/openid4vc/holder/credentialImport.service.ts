import type { ImportCredentialBody, ImportCredentialResponse, ImportedCredentialFormat } from '../types/holder.types'
import type { BaseRecordAny, JsonObject } from '@credo-ts/core'
import type { Request as Req } from 'express'

import {
  JsonTransformer,
  SdJwtVcRecord,
  W3cCredentialRecord,
  W3cJsonLdVerifiableCredential,
  W3cV2CredentialRecord,
  W3cV2DataIntegrityVerifiableCredential,
} from '@credo-ts/core'

import { BadRequestError, BaseError } from '../../../errors/errors'
import { isSdJwtCredential, verifySdJwtVcCredential } from '../../../utils/sdJwtVcVerifier'
import { verifyW3cCredential } from '../../../utils/w3cCredentialVerifier'
import { getVcdm2SubjectIds, hasDataIntegrityProof, isVcdm2JsonLdCredential } from '../../../vc-jsonld/ldpV2Record'
import { ldpVcV2RecordProps } from '../../../vc-jsonld/v2Presentation'

import { holderService } from './holder.service'
import { resolveSdJwtHolderBinding, resolveSubjectHolderBinding } from './importedCredentialBinding'

/**
 * Stores credentials that reached the holder outside OID4VCI and DIDComm. Each one is verified first, and must be
 * presentable: bound to a key of this wallet, or not bound to a holder at all.
 */
export class CredentialImportService {
  public async importCredential(agentReq: Req, body: ImportCredentialBody): Promise<ImportCredentialResponse> {
    const { credential } = body
    if (isSdJwtCredential(credential)) return await this.importSdJwtVc(agentReq, credential, body)
    if (credential && typeof credential === 'object' && !Array.isArray(credential)) {
      return await this.importJsonLd(agentReq, credential as JsonObject, body)
    }
    throw new BadRequestError(
      '"credential" must be a compact SD-JWT VC string or a W3C JSON-LD credential object with a "proof".',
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

    const { holder } = agent.sdJwtVc.fromCompact(credential)
    const { binding, kmsKeyId } = await resolveSdJwtHolderBinding(agent.context, holder)
    const record = new SdJwtVcRecord({ credentialInstances: [{ compactSdJwtVc: credential, kmsKeyId }] })
    this.applyTags(record, tags)
    return toResponse(await agent.sdJwtVc.store({ record }), 'dc+sd-jwt', binding)
  }

  private async importJsonLd(agentReq: Req, credential: JsonObject, { trustedIssuers, tags }: ImportCredentialBody) {
    const { agent } = agentReq
    await this.assertValidJsonLd(agentReq, credential, trustedIssuers)

    if (!isVcdm2JsonLdCredential(credential)) {
      const parsed = W3cJsonLdVerifiableCredential.fromJson(credential)
      const binding = await resolveSubjectHolderBinding(agent.context, parsed.credentialSubjectIds)
      const record = W3cCredentialRecord.fromCredential(parsed)
      this.applyTags(record, tags)
      return toResponse(await agent.w3cCredentials.store({ record }), 'ldp_vc', binding)
    }

    const [subjectIds] = getVcdm2SubjectIds([credential])
    const binding = await resolveSubjectHolderBinding(agent.context, subjectIds)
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

  private async assertValidJsonLd(
    agentReq: Req,
    credential: JsonObject,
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

    const { revocation, error } = result
    if (!result.isValid) {
      throw invalidCredential(
        revocation.revoked ? 'it is revoked' : (revocation.error ?? (error as Error | undefined)?.message),
      )
    }
    assertWithinValidityPeriod(credential)
    // Only Bitstring Status Lists are read; another status type is not checked by every verifier used above
    if (credential.credentialStatus && !revocation.checked) {
      throw invalidCredential('its credentialStatus type is not supported, so revocation could not be checked')
    }
  }

  private applyTags(record: BaseRecordAny, tags: ImportCredentialBody['tags']) {
    const sanitized = holderService.sanitizeTags(tags)
    if (sanitized) record.setTags(sanitized)
  }
}

/** Credo verifies the proof of a VCDM 2.0 Data Integrity credential but not its validity period. */
function assertWithinValidityPeriod(credential: JsonObject) {
  const from = credential.validFrom ?? credential.issuanceDate
  const until = credential.validUntil ?? credential.expirationDate
  // Written so that a date that cannot be parsed (NaN) fails too
  if (from !== undefined && !(Date.parse(String(from)) <= Date.now())) {
    throw invalidCredential(`it is not valid before ${String(from)}`)
  }
  if (until !== undefined && !(Date.parse(String(until)) >= Date.now())) {
    throw invalidCredential(`it expired on ${String(until)}`)
  }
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
