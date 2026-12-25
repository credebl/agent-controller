import type {
  OpenId4VcIssuanceSessionsCreateOffer,
  RevokeIssuanceSessionOptions,
  RevokeIssuanceSessionResult,
} from '../types/issuer.types'
import type { Request as Req } from 'express'

import { getPublicJwkFromVerificationMethod } from '@credo-ts/core'
import { OpenId4VcIssuanceSessionRepository, type OpenId4VcIssuanceSessionState } from '@credo-ts/openid4vc'

import { CredentialFormat, SignerMethod } from '../../../enums/enum'
import { BadRequestError, NotFoundError } from '../../../errors/errors'
import { STATUS_LISTS_PATH } from '../../../utils/constant'
import {
  checkAndCreateBitstringStatusList,
  checkAndCreateStatusList,
  getServerUrl,
  revokeBitstringInStatusList,
  revokeCredentialInStatusList,
} from '../../../utils/statusListService'
import { CREDENTIALS_CONTEXT_V2_URL, transformPayloadForVersion } from '../../../utils/vcContext'
import { DEFAULT_VCDM2_LDP_PROOF_TYPE, VCDM2_LDP_PROOF_TYPES } from '../../../vc-jsonld/constants'

const DEFAULT_REVOKE_MAX_ENTRIES = 100

/** Most status list entries one revoke request may select: REVOKE_MAX_ENTRIES, or 100 when it is not a positive integer. */
const revokeMaxEntries = () => {
  const configured = Number(process.env.REVOKE_MAX_ENTRIES)
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_REVOKE_MAX_ENTRIES
}

/** Keeps the types apart, so a stored index '5' does not match a requested 5. */
const revokeEntryKey = ({ listId, index }: { listId: string; index: number }) => JSON.stringify([listId, index])

class IssuanceSessionsService {
  public async createCredentialOffer(options: OpenId4VcIssuanceSessionsCreateOffer, agentReq: Req) {
    const { credentials, publicIssuerId } = options

    const issuer = await agentReq.agent.modules.openid4vc.issuer?.getIssuerByIssuerId(publicIssuerId)
    if (!issuer) {
      throw new NotFoundError(`Issuer with id ${publicIssuerId} not found`)
    }

    // Collected per credential position so StatusListInfo order matches `credentials`,
    // regardless of the order in which the parallel status list calls complete.
    const statusInfoByPosition: any[] = []

    const mappedCredentials = await Promise.all(
      credentials.map(async (cred, position) => {
        const supported = issuer.credentialConfigurationsSupported[cred.credentialSupportedId]

        const format = cred.format as unknown as CredentialFormat
        const isJsonLdFormat = format === CredentialFormat.JwtVcJsonLd || format === CredentialFormat.LdpVc
        // A payload that already is VCDM 2.0 counts as v2.0 too, so it never gets the VCDM 1.1 or status contexts
        const effectiveVersion =
          isJsonLdFormat && this.isVcdm2Credential(cred.payload, options.version) ? 'v2.0' : undefined

        this.validateCredentialConfig(cred, supported, effectiveVersion)
        await this.validateLdpProofType(cred, effectiveVersion, agentReq)

        const statusBlock = await this.processStatusList(cred, options, agentReq, statusInfoByPosition, position)

        const currentVct = cred.payload && 'vct' in cred.payload ? cred.payload.vct : undefined
        const statusProperty = isJsonLdFormat ? { credentialStatus: statusBlock } : { status: statusBlock }
        const transformedPayload = transformPayloadForVersion(
          {
            ...cred.payload,
            vct: currentVct ?? (typeof supported.vct === 'string' ? supported.vct : undefined),
            ...(statusBlock ? statusProperty : {}),
          },
          effectiveVersion,
          isJsonLdFormat && Boolean(statusBlock),
        )

        return {
          ...cred,
          payload: transformedPayload,
        }
      }),
    )

    const offerStatusInfo = statusInfoByPosition.filter(Boolean)

    options.issuanceMetadata ||= {}
    options.issuanceMetadata.credentials = mappedCredentials
    options.issuanceMetadata.isRevocable = options.isRevocable

    if (offerStatusInfo.length > 0) {
      options.issuanceMetadata.StatusListInfo = offerStatusInfo
    }

    const issuerModule = agentReq.agent.modules.openid4vc.issuer

    if (!issuerModule) {
      throw new Error('OID4VC issuer module not initialized')
    }
    const { credentialOffer, issuanceSession } = await issuerModule.createCredentialOffer({
      issuerId: publicIssuerId,
      issuanceMetadata: options.issuanceMetadata,
      credentialConfigurationIds: credentials.map((c) => c.credentialSupportedId),
      preAuthorizedCodeFlowConfig: options.preAuthorizedCodeFlowConfig,
      authorizationCodeFlowConfig: options.authorizationCodeFlowConfig,
      version: 'v1',
    })

    return { credentialOffer, issuanceSession }
  }

  private validateCredentialConfig(cred: any, supported: any, version?: string) {
    if (!supported) {
      throw new Error(`CredentialSupportedId '${cred.credentialSupportedId}' is not supported by issuer`)
    }
    if (supported.format !== cred.format) {
      throw new Error(
        `Format mismatch for '${cred.credentialSupportedId}': expected '${supported.format}', got '${cred.format}'`,
      )
    }

    const isW3cFormat =
      cred.format === CredentialFormat.JwtVcJson ||
      cred.format === CredentialFormat.JwtVcJsonLd ||
      cred.format === CredentialFormat.LdpVc

    if (isW3cFormat && !cred.payload?.credentialSubject) {
      throw new BadRequestError(
        `Credential payload for '${cred.credentialSupportedId}' must contain 'credentialSubject'`,
      )
    }

    if (
      version === 'v2.0' &&
      cred.payload?.issuer &&
      typeof cred.payload.issuer === 'object' &&
      !cred.payload.issuer.id
    ) {
      throw new BadRequestError(`Issuer object for '${cred.credentialSupportedId}' must contain 'id' property`)
    }

    this.validateSignerOptions(cred)
  }

  /**
   * Whether the credential is issued as VCDM 2.0: the offer asks for version 'v2.0', or the payload already is one (the
   * same test the credential mapper uses to sign it), e.g. a platform template with vcVersion v2.
   */
  private isVcdm2Credential(payload: Record<string, unknown> | undefined, version: string | undefined): boolean {
    if (version === 'v2.0') return true
    const context = payload?.['@context']
    const contexts: unknown[] = Array.isArray(context) ? context : [context]
    return contexts.includes(CREDENTIALS_CONTEXT_V2_URL) || Boolean(payload?.validFrom || payload?.validUntil)
  }

  /**
   * `proofType` applies to VCDM 2.0 `ldp_vc` credentials only. Each of their proofs needs an Ed25519 issuer key, and the
   * legacy suites a matching verification method (`Ed25519Signature2020` only `Ed25519VerificationKey2020`,
   * `Ed25519Signature2018` any other), so an offer that can't be signed is
   * rejected here instead of failing with `server_error` when the wallet requests the credential.
   */
  private async validateLdpProofType(cred: any, version: string | undefined, agentReq: Req) {
    const isVcdm2LdpVc = cred.format === CredentialFormat.LdpVc && this.isVcdm2Credential(cred.payload, version)
    if (cred.proofType !== undefined) {
      if (!(VCDM2_LDP_PROOF_TYPES as readonly unknown[]).includes(cred.proofType)) {
        throw new BadRequestError(
          `For ${cred.credentialSupportedId} : proofType must be one of ${VCDM2_LDP_PROOF_TYPES.join(', ')}`,
        )
      }
      if (!isVcdm2LdpVc) {
        throw new BadRequestError(
          `For ${cred.credentialSupportedId} : proofType is only supported for VCDM 2.0 ldp_vc credentials (version 'v2.0' or a ${CREDENTIALS_CONTEXT_V2_URL} context)`,
        )
      }
    }
    if (!isVcdm2LdpVc || cred.signerOptions?.method !== SignerMethod.Did || !cred.signerOptions.did) return

    const proofType = cred.proofType ?? DEFAULT_VCDM2_LDP_PROOF_TYPE
    // The credential mapper signs with the first verification method of the issuer DID
    const didDocument = await agentReq.agent.dids.resolveDidDocument(cred.signerOptions.did)
    const verificationMethod = didDocument.verificationMethod?.[0]
    if (!verificationMethod) return

    const jwk = getPublicJwkFromVerificationMethod(verificationMethod).toJson() as { kty?: string; crv?: string }
    if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519') {
      throw new BadRequestError(
        `For ${cred.credentialSupportedId} : a VCDM 2.0 ldp_vc credential (${proofType}) needs an Ed25519 issuer key, but ${cred.signerOptions.did} uses a ${jwk.kty}${jwk.crv ? ` ${jwk.crv}` : ''} key`,
      )
    }
    if (proofType === 'Ed25519Signature2020' && verificationMethod.type !== 'Ed25519VerificationKey2020') {
      throw new BadRequestError(
        `For ${cred.credentialSupportedId} : Ed25519Signature2020 needs an Ed25519VerificationKey2020 verification method, but ${verificationMethod.id} is a ${verificationMethod.type}. Use Ed25519Signature2018 or eddsa-jcs-2022, or a DID created with verificationMethodType Ed25519VerificationKey2020`,
      )
    }
    if (proofType === 'Ed25519Signature2018' && verificationMethod.type === 'Ed25519VerificationKey2020') {
      throw new BadRequestError(
        `For ${cred.credentialSupportedId} : Ed25519Signature2018 can't be verified with the Ed25519VerificationKey2020 verification method ${verificationMethod.id}. Use Ed25519Signature2020 or eddsa-jcs-2022 with this DID`,
      )
    }
  }

  private validateSignerOptions(cred: any) {
    if (!cred.signerOptions?.method) {
      throw new BadRequestError(
        `signerOptions must be provided and allowed methods are ${Object.values(SignerMethod).join(', ')}`,
      )
    }

    if (cred.signerOptions.method === SignerMethod.Did && !cred.signerOptions.did) {
      throw new BadRequestError(
        `For ${cred.credentialSupportedId} : did must be present inside signerOptions if SignerMethod is 'did' `,
      )
    }

    if (cred.signerOptions.method === SignerMethod.X5c && !cred.signerOptions.x5c) {
      throw new BadRequestError(
        `For ${cred.credentialSupportedId} : x5c must be present inside signerOptions if SignerMethod is 'x5c' `,
      )
    }
  }

  private async processStatusList(
    cred: any,
    options: OpenId4VcIssuanceSessionsCreateOffer,
    agentReq: Req,
    statusInfoByPosition: any[],
    position: number,
  ) {
    if (!options.isRevocable) {
      return undefined
    }

    const effectiveIssuerDid = cred.signerOptions?.method === SignerMethod.Did ? cred.signerOptions.did : undefined
    const effectiveStatusList = cred.statusListDetails || options.statusListDetails

    const isSdJwtFormat = [CredentialFormat.VcSdJwt, CredentialFormat.DcSdJwt].includes(
      cred.format as unknown as CredentialFormat,
    )
    const isJsonLdFormat = cred.format === CredentialFormat.JwtVcJsonLd || cred.format === CredentialFormat.LdpVc

    if (!isSdJwtFormat && !isJsonLdFormat) {
      throw new BadRequestError(`Revocation is only supported for SD-JWT and W3C JSON-LD formats, got '${cred.format}'`)
    }

    if (!process.env.STATUS_LIST_SERVER_URL) {
      throw new BadRequestError('Cannot create revocable credentials: STATUS_LIST_SERVER_URL is not configured')
    }

    if (cred.signerOptions.method !== SignerMethod.Did || !effectiveIssuerDid) {
      throw new BadRequestError(`Revocation is not supported without a DID signer (found ${cred.signerOptions.method})`)
    }

    if (!effectiveStatusList) {
      throw new BadRequestError('Status list details must be provided for revocable credentials')
    }

    const listUri = `${getServerUrl()}/${STATUS_LISTS_PATH}/${effectiveStatusList.listId}`

    if (isJsonLdFormat) {
      await checkAndCreateBitstringStatusList(
        agentReq.agent as any,
        effectiveStatusList.listId,
        effectiveIssuerDid,
        effectiveStatusList.listSize,
      )
    } else {
      await checkAndCreateStatusList(
        agentReq.agent as any,
        effectiveStatusList.listId,
        effectiveIssuerDid,
        effectiveStatusList.listSize,
      )
    }

    statusInfoByPosition[position] = {
      credentialSupportedId: cred.credentialSupportedId,
      listId: effectiveStatusList.listId,
      index: effectiveStatusList.index,
      issuerDid: effectiveIssuerDid,
      position,
      ...(isJsonLdFormat ? { mechanism: 'bitstring' } : {}),
    }

    if (isJsonLdFormat) {
      return {
        id: `${listUri}#${effectiveStatusList.index}`,
        type: 'BitstringStatusListEntry',
        statusPurpose: 'revocation',
        statusListIndex: String(effectiveStatusList.index),
        statusListCredential: listUri,
      }
    }

    return {
      status_list: {
        uri: listUri,
        idx: effectiveStatusList.index,
      },
    }
  }

  public async getIssuanceSessionsById(agentReq: Req, sessionId: string) {
    const issuer = agentReq.agent.modules.openid4vc.issuer
    if (!issuer) {
      throw new Error('OID4VC issuer module not initialized')
    }
    return issuer.getIssuanceSessionById(sessionId)
  }

  public async getIssuanceSessionsByQuery(
    agentReq: Req,
    cNonce?: string,
    publicIssuerId?: string,
    preAuthorizedCode?: string,
    state?: OpenId4VcIssuanceSessionState,
    credentialOfferUri?: string,
    authorizationCode?: string,
  ) {
    const issuanceSessionRepository = agentReq.agent.dependencyManager.resolve(OpenId4VcIssuanceSessionRepository)
    const issuanceSessions = await issuanceSessionRepository.findByQuery(agentReq.agent.context, {
      cNonce,
      issuerId: publicIssuerId,
      preAuthorizedCode,
      state,
      credentialOfferUri,
      authorizationCode,
    })

    return issuanceSessions
  }

  /**
   * update an existing issuance session metadata, useful for mobile edge
   * agents that will scan QR codes to notify the system of their
   * wallet user id
   *
   * @param issuerAgent
   * @param sessionId
   * @param metadata
   * @returns the updated issuance session record
   */
  public async updateSessionIssuanceMetadataById(agentReq: Req, sessionId: string, metadata: Record<string, unknown>) {
    const issuanceSessionRepository = agentReq.agent.dependencyManager.resolve(OpenId4VcIssuanceSessionRepository)

    const record = await issuanceSessionRepository.findById(agentReq.agent.context, sessionId)

    if (!record) {
      throw new NotFoundError(`Issuance session with id ${sessionId} not found`)
    }

    record.issuanceMetadata = {
      ...record.issuanceMetadata,
      ...metadata,
    }

    await issuanceSessionRepository.update(agentReq.agent.context, record)

    return record
  }

  /**
   * deletes ann issuance session by id
   *
   * @param sessionId
   * @param issuerAgent
   */
  public async deleteById(agentReq: Req, sessionId: string): Promise<void> {
    const issuanceSessionRepository = agentReq.agent.dependencyManager.resolve(OpenId4VcIssuanceSessionRepository)
    await issuanceSessionRepository.deleteById(agentReq.agent.context, sessionId)
  }

  public async revokeBySessionId(
    agentReq: Req,
    sessionId: string,
    options?: RevokeIssuanceSessionOptions,
  ): Promise<RevokeIssuanceSessionResult> {
    this.assertJsonBody(agentReq)
    const requestedEntries = this.validateRevokeEntries(options)

    const issuanceSessionRepository = agentReq.agent.dependencyManager.resolve(OpenId4VcIssuanceSessionRepository)
    const record = await issuanceSessionRepository.findById(agentReq.agent.context, sessionId)

    if (!record) {
      throw new NotFoundError(`Issuance session with id ${sessionId} not found`)
    }

    const statusInfo = record.issuanceMetadata?.StatusListInfo as any[]
    if (!statusInfo || statusInfo.length === 0) {
      throw new Error(`No status list information found for session ${sessionId}`)
    }

    if (!process.env.STATUS_LIST_SERVER_URL) {
      throw new BadRequestError('Cannot execute revocation: STATUS_LIST_SERVER_URL is not configured')
    }

    let toRevoke = statusInfo
    if (requestedEntries) {
      // Validate every requested entry before flipping anything.
      const sessionKeys = new Set(statusInfo.map((info) => revokeEntryKey(info)))
      const unknown = requestedEntries.filter((entry) => !sessionKeys.has(revokeEntryKey(entry)))
      if (unknown.length > 0) {
        throw new BadRequestError(
          `Entries not found in issuance session ${sessionId}: ${unknown
            .map((entry) => `${entry.listId}#${entry.index}`)
            .join(', ')}`,
        )
      }
      const requestedKeys = new Set(requestedEntries.map((entry) => revokeEntryKey(entry)))
      toRevoke = statusInfo.filter((info) => requestedKeys.has(revokeEntryKey(info)))
    }

    const revoked: RevokeIssuanceSessionResult['revoked'] = []
    await toRevoke.reduce(async (previous, info) => {
      await previous
      if (info.mechanism === 'bitstring') {
        await revokeBitstringInStatusList(agentReq.agent as any, info.listId, info.index, info.issuerDid)
      } else {
        await revokeCredentialInStatusList(agentReq.agent as any, info.listId, info.index, info.issuerDid)
      }
      revoked.push({
        credentialSupportedId: info.credentialSupportedId,
        listId: info.listId,
        index: info.index,
        mechanism: info.mechanism === 'bitstring' ? 'bitstring' : 'token',
      })
    }, Promise.resolve())

    return {
      message: requestedEntries
        ? 'Selected credentials in session revoked successfully'
        : 'Credentials in session revoked successfully',
      revoked,
    }
  }

  /**
   * Returns the de-duplicated entries to revoke, or undefined when every credential of the session
   * should be revoked (no body / no `entries`).
   */
  private validateRevokeEntries(options?: RevokeIssuanceSessionOptions) {
    if (options?.entries === undefined) {
      return undefined
    }

    const { entries } = options
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new BadRequestError('entries must be a non-empty array of { listId, index }')
    }
    const maxEntries = revokeMaxEntries()
    if (entries.length > maxEntries) {
      throw new BadRequestError(`entries may select at most ${maxEntries} credentials`)
    }

    const unique = new Map<string, { listId: string; index: number }>()
    for (const entry of entries) {
      if (
        !entry ||
        typeof entry.listId !== 'string' ||
        entry.listId.length === 0 ||
        !Number.isInteger(entry.index) ||
        entry.index < 0
      ) {
        throw new BadRequestError('Each entry must be { listId: string, index: integer >= 0 }')
      }
      const key = revokeEntryKey(entry)
      if (!unique.has(key)) {
        unique.set(key, { listId: entry.listId, index: entry.index })
      }
    }
    return [...unique.values()]
  }

  /**
   * A revoke body the JSON parser skipped (another content type) reaches the controller as no body at all, which
   * would revoke every credential of the session. Reject it instead.
   */
  private assertJsonBody(agentReq: Req) {
    const headers = agentReq.headers ?? {}
    const hasBody = Number(headers['content-length'] ?? 0) > 0 || headers['transfer-encoding'] !== undefined
    if (hasBody && !agentReq.is?.('application/json')) {
      throw new BadRequestError('The request body must be JSON (Content-Type: application/json)')
    }
  }
}

export const issuanceSessionService = new IssuanceSessionsService()
