import type {
  AcceptProofRequest,
  AuthorizeRequestCredentialOffer,
  CredentialListQuery,
  CredentialNotificationEvent,
  CredentialNotificationResult,
  CredentialTags,
  DeleteCredentialBody,
  PaginatedCredentials,
  RequestCredentialBody,
  ResolveCredentialOfferBody,
  ResolveProofRequest,
} from '../types/holder.types'
import type { BaseRecordAny, Kms } from '@credo-ts/core'
import type {
  OpenId4VcAuthorizationCodeTokenRequestOptions,
  OpenId4VciCredentialResponse,
  OpenId4VciPreAuthorizedTokenRequestOptions,
  OpenId4VciResolvedCredentialOffer,
  OpenId4VciTokenRequestOptions,
} from '@credo-ts/openid4vc'
import type { Request as Req } from 'express'

import {
  DcqlError,
  GenericRecord,
  Mdoc,
  SdJwtVcRecord,
  MdocRecord,
  W3cCredentialRecord,
  W3cCredentialRepository,
  W3cCredentialService,
  W3cV2CredentialRecord,
  W3cV2CredentialRepository,
  JsonTransformer,
  // W3cV2CredentialService,
} from '@credo-ts/core'
import {
  OpenId4VciAuthorizationFlow,
  authorizationCodeGrantIdentifier,
  preAuthorizedCodeGrantIdentifier,
} from '@credo-ts/openid4vc'

import { StatusException } from '../../../errors/StatusException'
import { BadRequestError, NotFoundError } from '../../../errors/errors'
import { runInHolderReceiptContext } from '../../../utils/holderReceiptContext'
import {
  annotateRecordsFromReceipt,
  getIssuerTrust,
  isIssuerTrustAccepted,
  isIssuerTrustPending,
  markIssuerTrustAccepted,
} from '../../../utils/issuerTrust'
import { ISSUER_TRUST_ACCEPTED_TAG, ISSUER_TRUST_TAG } from '../../../utils/issuerTrustTypes'
import { LDP_VC_V2_RECORD_TAG } from '../../../vc-jsonld/ldpV2Record'
import { installOpenId4VciV2LdpHolder } from '../../../vc-jsonld/oid4vciV2Holder'
import { CredentialType } from '../types/holder.types'

import { normalizeCredentialBinding } from './credentialBindingOptions'
import {
  assertOfferAcceptsHolderDid,
  assertOfferAcceptsNewKeyBinding,
  assertW3cCredentialsBoundToHolderDid,
  getCredentialBindingResolver,
} from './credentialBindingResolver'
import { withReadableErrors } from './holderErrors'
import {
  applyDcqlSelection,
  applyPresentationExchangeSelection,
  assertDcqlSelectionResponseCompatibility,
  filterPendingIssuerCredentialsFromDcql,
  filterPendingIssuerCredentialsFromPex,
  restrictDcqlQueryResultToSelection,
} from './proofRequestSelection'
type FilterValue = string | string[] | undefined

installOpenId4VciV2LdpHolder()

class NotificationTimeoutError extends Error {}

interface CredentialNotificationContext {
  enabled: boolean
  metadata: OpenId4VciResolvedCredentialOffer['metadata']
  accessToken: string
  dpop?: OpenId4VciTokenRequestOptions['dpop']
}

export class HolderService {
  private HOLDER_REDIRECT = process.env.HOLDER_REDIRECT ?? 'http://localhost:4001/redirect'
  private HOLDER_CLIENT_ID = process.env.HOLDER_CLIENT_ID ?? 'wallet'
  // How long to wait for the issuer to answer an OID4VCI notification before giving up on it
  private NOTIFICATION_TIMEOUT_MS = Number(process.env.OID4VCI_NOTIFICATION_TIMEOUT_MS) || 5000

  // Tags are dynamic - allow all string/string[] values
  private readonly DEFAULT_PAGE = 1
  private readonly DEFAULT_PAGE_SIZE = 20
  private readonly MAX_PAGE_SIZE = 100

  public async getSdJwtCredentials(agentReq: Req, query: CredentialListQuery = {}) {
    const tagQuery = this.buildTagQuery({
      credentialType: query.credentialType,
      vct: query.vct,
    })
    const records = await agentReq.agent.sdJwtVc.findAllByQuery(tagQuery)
    return this.paginateRecords(records, query, ['credentialType', 'vct', 'name', 'reference', 'issuer'])
  }

  public async getMdocCredentials(agentReq: Req, query: CredentialListQuery = {}) {
    const tagQuery = this.buildTagQuery({
      credentialType: query.credentialType,
      docType: query.docType,
    })
    const records = await agentReq.agent.mdoc.findAllByQuery(tagQuery)
    return this.paginateRecords(records, query, ['credentialType', 'docType', 'name', 'reference', 'issuer'])
  }

  public async getW3cCredentials(agentReq: Req, query: CredentialListQuery = {}) {
    const w3cCredentialRepository = agentReq.agent.dependencyManager.resolve(W3cCredentialRepository)
    const tagQuery = this.buildTagQuery({
      credentialType: query.credentialType,
      types: query.types,
    })
    const w3cRecords = await w3cCredentialRepository.findByQuery(agentReq.agent.context, tagQuery)
    // VCDM 2.0 ldp_vc credentials are kept in generic records (Credo has no record type for their proofs)
    const v2Records = await agentReq.agent.genericRecords.findAllByQuery({ [LDP_VC_V2_RECORD_TAG]: 'true' })
    const records = [...w3cRecords, ...this.filterV2LdpRecords(v2Records, query)]
    return this.paginateRecords(records, query, [
      'credentialType',
      'types',
      'name',
      'reference',
      'issuer',
      'vct',
      'docType',
    ])
  }

  private filterV2LdpRecords(records: GenericRecord[], query: CredentialListQuery): GenericRecord[] {
    // VCDM 2.0 records carry no `credentialType` tag, so they cannot match that filter
    if (this.normalizeFilterValue(query.credentialType)) return []
    const wanted = this.normalizeFilterValue(query.types)
    if (!wanted) return records
    const wantedTypes = Array.isArray(wanted) ? wanted : [wanted]
    return records.filter((record) => {
      const types = record.getTags().types
      return wantedTypes.every((type) => Array.isArray(types) && types.includes(type))
    })
  }

  private normalizeFilterValue(value: FilterValue): FilterValue {
    if (value === undefined || value === null || value === '') {
      return undefined
    }
    if (Array.isArray(value)) {
      const filtered = value
        .map((v) => (typeof v === 'string' ? v.trim() : v))
        .filter((v) => v !== undefined && v !== null && v !== '')
      return filtered.length > 0 ? filtered : undefined
    }
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.includes(',')) {
        const parts = trimmed
          .split(',')
          .map((p) => p.trim())
          .filter((p) => p !== '')
        return parts.length > 0 ? parts : undefined
      }
      return trimmed === '' ? undefined : trimmed
    }
    return value
  }

  private buildTagQuery(filters: Record<string, string | string[] | undefined>) {
    const query: Record<string, string | string[]> = {}
    for (const [key, value] of Object.entries(filters)) {
      const normalized = this.normalizeFilterValue(value)
      if (normalized !== undefined && normalized !== null) {
        if (Array.isArray(normalized)) {
          if (normalized.length === 0) continue
          query[key] = normalized
        } else if (normalized !== '') {
          query[key] = normalized
        }
      }
    }
    return query
  }

  private hasListParams(query: CredentialListQuery) {
    return Object.values(query).some((value) => value !== undefined && value !== null && value !== '')
  }

  private getTagValue(tags: Record<string, unknown>, key: string): unknown {
    if (!tags || typeof tags !== 'object') return undefined
    if (key in tags) {
      return tags[key]
    }
    // Try case-insensitive lookup for backward compatibility
    const lowerKey = key.toLowerCase()
    for (const [k, v] of Object.entries(tags)) {
      if (k.toLowerCase() === lowerKey) {
        return v
      }
    }
    return undefined
  }

  private matchesSearchInTags(tags: Record<string, unknown>, needle: string, searchableTags: string[]): boolean {
    return searchableTags.some((tag) => {
      const value = this.getTagValue(tags, tag)
      if (value === undefined || value === null) return false
      const values = Array.isArray(value) ? value : [value]
      return values.some((item) => typeof item === 'string' && item.toLowerCase().includes(needle))
    })
  }

  private matchesSearchInRecord(recordAny: any, needle: string): boolean {
    const fallbackFields = ['id', 'name', 'reference', 'issuerId', 'issuer']
    for (const field of fallbackFields) {
      const value = recordAny[field]
      if (typeof value === 'string' && value.toLowerCase().includes(needle)) {
        return true
      }
    }

    if (recordAny.credential && typeof recordAny.credential === 'object') {
      try {
        const credStr = JSON.stringify(recordAny.credential).toLowerCase()
        if (credStr.includes(needle)) return true
      } catch {
        // ignore
      }
    }
    return false
  }

  private matchesSearch(record: BaseRecordAny, q: string, searchableTags: string[]) {
    const needle = q.trim().toLowerCase()
    if (!needle) return true

    const tags = (record.getTags ? record.getTags() : (record as any).tags) as Record<string, unknown> | undefined

    if (tags && typeof tags === 'object') {
      if (this.matchesSearchInTags(tags, needle, searchableTags)) {
        return true
      }
    }

    return this.matchesSearchInRecord(record as any, needle)
  }

  private validateAndNormalizePagination(query: CredentialListQuery) {
    let page = this.DEFAULT_PAGE
    let pageSize = this.DEFAULT_PAGE_SIZE

    if (query.page !== undefined && query.page !== null) {
      const pageNum = Number(query.page)
      if (!Number.isInteger(pageNum) || pageNum < 1) {
        throw new StatusException('Invalid page. page must be an integer >= 1', 400)
      }
      page = pageNum
    }

    if (query.pageSize !== undefined && query.pageSize !== null) {
      const pageSizeNum = Number(query.pageSize)
      if (!Number.isInteger(pageSizeNum) || pageSizeNum < 1 || pageSizeNum > this.MAX_PAGE_SIZE) {
        throw new StatusException(
          `Invalid pageSize. pageSize must be an integer between 1 and ${this.MAX_PAGE_SIZE}`,
          400,
        )
      }
      pageSize = pageSizeNum
    }

    return { page, pageSize }
  }

  private paginateRecords<T extends BaseRecordAny>(
    records: T[],
    query: CredentialListQuery,
    searchableTags: string[],
  ): T[] | PaginatedCredentials<Record<string, unknown>> {
    const filtered = query.q
      ? records.filter((record) => this.matchesSearch(record, query.q as string, searchableTags))
      : records

    if (!this.hasListParams(query)) {
      return filtered
    }

    const { page, pageSize } = this.validateAndNormalizePagination(query)
    const total = filtered.length
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize)
    const start = (page - 1) * pageSize
    const end = start + pageSize
    const data = filtered.slice(start, end).map((record) => {
      const recordJson = JsonTransformer.toJSON(record) as Record<string, unknown>
      const recordTags = record.getTags ? record.getTags() : (recordJson.tags as any)
      const issuerTrust = getIssuerTrust(record)
      return {
        ...recordJson,
        tags: recordTags,
        // `issuerTrust` is `untrusted`/`unknown` until the holder accepts the credential, see acceptCredentialIssuerTrust.
        ...(issuerTrust
          ? {
              issuerTrust,
              issuerTrustAccepted: isIssuerTrustAccepted(record),
              issuerTrustPending: isIssuerTrustPending(record),
            }
          : {}),
      }
    })

    const filters: CredentialListQuery = {}
    if (query.q) filters.q = query.q.trim()
    if (query.credentialType) filters.credentialType = query.credentialType
    if (query.vct) filters.vct = query.vct
    if (query.docType) filters.docType = query.docType
    if (query.types) filters.types = query.types
    if (query.issuer) filters.issuer = query.issuer
    if (query.name) filters.name = query.name
    if (query.reference) filters.reference = query.reference

    return {
      data,
      pagination: {
        page,
        pageSize,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
      filters: Object.keys(filters).length > 0 ? filters : undefined,
    } as PaginatedCredentials<Record<string, unknown>>
  }

  private sanitizeTags(tags?: CredentialTags): CredentialTags | undefined {
    if (!tags || typeof tags !== 'object') return undefined
    const sanitized: CredentialTags = {}
    for (const key of Object.keys(tags)) {
      // The trust result is computed by the agent. Caller metadata must not be able to turn an untrusted issuer into a
      // trusted one before the credential is stored.
      if (key === ISSUER_TRUST_TAG || key === ISSUER_TRUST_ACCEPTED_TAG) continue
      const value = (tags as any)[key]
      if (Array.isArray(value)) {
        const cleaned = value.filter((v) => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
        if (cleaned.length > 0) {
          sanitized[key] = cleaned
        }
      } else if (typeof value === 'string' && value.trim() !== '') {
        sanitized[key] = value.trim()
      }
      // allow dynamic keys as-is if valid
    }
    return Object.keys(sanitized).length > 0 ? sanitized : undefined
  }

  public async decodeMdocCredential(
    agentReq: Req,
    options: {
      base64Url: string
    },
  ) {
    const credential = Mdoc.fromBase64Url(options.base64Url)
    return {
      namespace: credential.issuerSignedNamespaces,
      docType: credential.docType,
      validityInfo: credential.validityInfo,
      issuerSignedCertificateChain: credential.issuerSignedCertificateChain,
    } as any
  }

  public async resolveCredentialOffer(agentReq: Req, body: ResolveCredentialOfferBody) {
    return withReadableErrors(
      async () =>
        (await agentReq.agent.modules.openid4vc.holder.resolveCredentialOffer(body.credentialOfferUri)) as any,
    )
  }

  public async requestAuthorizationForCredential(agentReq: Req, body: AuthorizeRequestCredentialOffer) {
    return withReadableErrors(() => this.authorizeCredentialRequest(agentReq, body))
  }

  private async authorizeCredentialRequest(agentReq: Req, body: AuthorizeRequestCredentialOffer) {
    const resolvedCredentialOffer = await agentReq.agent.modules.openid4vc.holder.resolveCredentialOffer(
      body.credentialOfferUri,
    )
    const resolvedAuthorization = await this.initiateAuthorization(
      agentReq,
      resolvedCredentialOffer,
      body.credentialsToRequest,
    )

    let actionToTake = ''
    let authorizationRequestUrl: string | undefined = undefined
    let codeVerifier: string | undefined = undefined

    switch (resolvedAuthorization.authorizationFlow) {
      case 'Oauth2Redirect':
        actionToTake = 'Open the authorizationRequestUrl in your browser.'
        authorizationRequestUrl = resolvedAuthorization.authorizationRequestUrl
        codeVerifier = resolvedAuthorization.codeVerifier
        break
      case 'PresentationDuringIssuance':
        actionToTake = 'Presentation during issuance not supported yet'
        break
      case 'PreAuthorized':
        if (resolvedCredentialOffer.credentialOfferPayload.grants?.[preAuthorizedCodeGrantIdentifier]?.tx_code) {
          actionToTake = 'Ask for txcode from issuer and use it further'
        }
        break
    }

    return { actionToTake, authorizationRequestUrl, codeVerifier } as any
  }

  public async requestCredential(agentReq: Req, body: RequestCredentialBody) {
    return withReadableErrors(() => this.requestAndStoreFromOffer(agentReq, body))
  }

  private async requestAndStoreFromOffer(agentReq: Req, body: RequestCredentialBody) {
    const resolvedCredentialOffer = await agentReq.agent.modules.openid4vc.holder.resolveCredentialOffer(
      body.credentialOfferUri,
    )

    let options: OpenId4VciTokenRequestOptions
    if (resolvedCredentialOffer.credentialOfferPayload.grants?.[preAuthorizedCodeGrantIdentifier]) {
      options = {
        resolvedCredentialOffer,
        txCode: body.txCode,
      } as OpenId4VciPreAuthorizedTokenRequestOptions
    } else {
      options = {
        resolvedCredentialOffer,
        code: body.authorizationCode,
        clientId: this.HOLDER_CLIENT_ID,
        codeVerifier: body.codeVerifier,
        redirectUri: this.HOLDER_REDIRECT,
      } as OpenId4VcAuthorizationCodeTokenRequestOptions
    }

    return (await this.requestAndStoreCredentials(agentReq, resolvedCredentialOffer, options, body)) as any
  }
  private async requestAndStoreCredentials(
    agentReq: Req,
    resolvedCredentialOffer: OpenId4VciResolvedCredentialOffer,
    options: OpenId4VciTokenRequestOptions,
    { credentialsToRequest, tags, sendNotification = true, ...bindingBody }: RequestCredentialBody,
  ) {
    // Validate the caller's binding choice before the token request: a bad choice must not consume the offer or PIN.
    const binding = normalizeCredentialBinding(bindingBody)
    const offeredIds = resolvedCredentialOffer.credentialOfferPayload.credential_configuration_ids
    const notOffered = credentialsToRequest?.filter((id) => !offeredIds.includes(id)) ?? []
    if (notOffered.length > 0) {
      throw new BadRequestError(`Credentials not in the offer: ${notOffered.join(', ')}`)
    }
    if (credentialsToRequest?.length === 0) {
      throw new BadRequestError('credentialsToRequest must not be empty')
    }

    const credentialConfigurationIds = credentialsToRequest?.length ? credentialsToRequest : offeredIds
    if (binding.mode === 'existing-did' && binding.holderDidUrl) {
      await assertOfferAcceptsHolderDid(agentReq.agent.context, resolvedCredentialOffer, credentialConfigurationIds, {
        holderDidUrl: binding.holderDidUrl,
        bindingPolicy: binding.policy,
      })
    } else {
      assertOfferAcceptsNewKeyBinding(agentReq.agent.context, resolvedCredentialOffer, credentialConfigurationIds, {
        didMethod: binding.didMethod,
        signatureAlgorithm: binding.signatureAlgorithm,
      })
    }

    const tokenResponse = await agentReq.agent.modules.openid4vc.holder.requestToken({ ...options })
    const credentialResponse = await runInHolderReceiptContext(async () => {
      const response = await agentReq.agent.modules.openid4vc.holder.requestCredentials({
        ...options,
        credentialConfigurationIds,
        credentialBindingResolver: getCredentialBindingResolver({
          requestBatch: false,
          holderDidUrl: binding.holderDidUrl,
          bindingPolicy: binding.policy,
          didMethod: binding.didMethod,
          signatureAlgorithm: binding.signatureAlgorithm,
        }),
        ...(binding.signatureAlgorithm
          ? {
              allowedProofOfPossessionSignatureAlgorithms: [
                binding.signatureAlgorithm as Kms.KnownJwaSignatureAlgorithm,
              ],
            }
          : {}),
        ...tokenResponse,
      })

      // Tag the records here, while the hook's trust decisions are still in scope, then store them below as usual.
      annotateRecordsFromReceipt(response.credentials.map(({ record }) => record))

      return response
    })

    const notificationContext: CredentialNotificationContext = {
      enabled: sendNotification,
      metadata: resolvedCredentialOffer.metadata,
      accessToken: tokenResponse.accessToken,
      dpop: credentialResponse.dpop,
    }

    if (binding.mode === 'existing-did' && binding.holderDidUrl && binding.policy !== 'prefer') {
      try {
        assertW3cCredentialsBoundToHolderDid(
          credentialResponse.credentials.map((response) => response.record),
          binding.holderDidUrl,
        )
      } catch (error) {
        // None of the credentials is stored, so tell the issuer that each of them failed
        await this.sendCredentialNotifications(
          agentReq,
          notificationContext,
          credentialResponse.credentials.map((response) => ({ response, event: 'credential_failure' })),
        )
        throw error
      }
    }

    const sanitizedTags = this.sanitizeTags(tags)

    const results = await this.settleUntilFirstRejection(
      credentialResponse.credentials.map(async ({ record: credentialRecord }) => {
        if (sanitizedTags && Object.keys(sanitizedTags).length > 0) {
          try {
            credentialRecord.setTags(sanitizedTags as any)
          } catch (error) {
            // Ignore tag setting errors to avoid blocking issuance
          }
        }

        if (
          credentialRecord instanceof W3cCredentialRecord ||
          (credentialRecord as any).type === 'W3cCredentialRecord'
        ) {
          return await agentReq.agent.w3cCredentials.store({
            record: credentialRecord as W3cCredentialRecord,
          })
        }

        /*
        W3C V2.0 Support
        if (
          credentialRecord instanceof W3cV2CredentialRecord ||
          (credentialRecord as any).type === 'W3cV2CredentialRecord'
        ) {
          return await agentReq.agent.w3cV2Credentials.store({
            record: credentialRecord as W3cV2CredentialRecord,
          })
        }
        */

        const generic: unknown = credentialRecord
        if (generic instanceof GenericRecord) {
          return await agentReq.agent.genericRecords.save({
            id: generic.id,
            content: generic.content,
            tags: generic.getTags(),
          })
        }
        if (credentialRecord instanceof MdocRecord) {
          return await agentReq.agent.mdoc.store({ record: credentialRecord })
        }
        if (credentialRecord instanceof SdJwtVcRecord) {
          return await agentReq.agent.sdJwtVc.store({
            record: credentialRecord,
          })
        }
        throw new Error(
          `Unsupported credential record type: ${(credentialRecord as any)?.type || typeof credentialRecord}`,
        )
      }),
    )

    // credential_accepted for each stored credential, credential_failure for each one that could not be stored.
    // A credential still being stored when another one failed gets no notification.
    const notifications = await this.sendCredentialNotifications(
      agentReq,
      notificationContext,
      credentialResponse.credentials.map((response, index) => ({
        response,
        event: results[index] && (results[index].status === 'fulfilled' ? 'credential_accepted' : 'credential_failure'),
      })),
    )

    const rejected = results.find((result): result is PromiseRejectedResult => result?.status === 'rejected')
    if (rejected) {
      throw rejected.reason
    }

    return results.map((result, index) => ({
      ...JsonTransformer.toJSON((result as PromiseFulfilledResult<BaseRecordAny>).value),
      notification: notifications[index],
    })) as any
  }

  /**
   * Like `Promise.allSettled`, but returns as soon as one promise rejects, so a store that never settles
   * cannot hold back the error of another. Promises that are still pending then are `undefined`.
   */
  private settleUntilFirstRejection<T>(promises: Promise<T>[]): Promise<Array<PromiseSettledResult<T> | undefined>> {
    const results: Array<PromiseSettledResult<T> | undefined> = promises.map(() => undefined)
    return new Promise((resolve) => {
      let pending = promises.length
      let snapshotScheduled = false
      if (pending === 0) resolve(results)
      promises.forEach((promise, index) => {
        promise.then(
          (value) => {
            results[index] = { status: 'fulfilled', value }
            if (--pending === 0) resolve(results)
          },
          (reason) => {
            results[index] = { status: 'rejected', reason }
            if (snapshotScheduled) return
            snapshotScheduled = true
            // Take the snapshot once the handlers of stores that have already settled (e.g. several that
            // failed at once) have run, without waiting for stores still in progress. A copy, so stores
            // that settle later do not change what the caller sees.
            setImmediate(() => resolve([...results]))
          },
        )
      })
    })
  }

  /**
   * Sends an OID4VCI notification to the issuer for each credential, one at a time: an issuer may record
   * each notification on the issuance session, and parallel updates of one session can overwrite each other.
   * A notification that is not sent is logged and reported, but never fails the request.
   */
  private async sendCredentialNotifications(
    agentReq: Req,
    context: CredentialNotificationContext,
    credentials: Array<{ response: OpenId4VciCredentialResponse; event?: CredentialNotificationEvent }>,
  ): Promise<CredentialNotificationResult[]> {
    const [first, ...rest] = credentials
    if (!first) return []

    const sent = await this.sendCredentialNotification(agentReq, context, first.response, first.event)
    if (sent.timedOut) {
      // A timed-out call cannot be cancelled and may still reach the issuer, so a further call could
      // update the issuance session at the same time
      const skipped: CredentialNotificationResult = {
        status: 'skipped',
        reason: 'An earlier notification to this issuer timed out',
      }
      return [sent.result, ...rest.map(() => skipped)]
    }
    return [sent.result, ...(await this.sendCredentialNotifications(agentReq, context, rest))]
  }

  private async sendCredentialNotification(
    agentReq: Req,
    { enabled, metadata, accessToken, dpop }: CredentialNotificationContext,
    { notificationId, credentialConfigurationId }: OpenId4VciCredentialResponse,
    event: CredentialNotificationEvent | undefined,
  ): Promise<{ result: CredentialNotificationResult; timedOut: boolean }> {
    const skipped = (reason: string) => ({ result: { status: 'skipped', reason } as const, timedOut: false })
    if (!enabled) return skipped('sendNotification is false')
    if (!event) return skipped('The credential was still being stored when another one failed')
    if (!metadata.credentialIssuer.notification_endpoint) return skipped('Issuer metadata has no notification_endpoint')
    if (!notificationId) return skipped('Credential response has no notification_id')

    try {
      await this.withTimeout(
        agentReq.agent.modules.openid4vc.holder.sendNotification({
          metadata,
          accessToken,
          dpop,
          notificationId,
          notificationEvent: event,
        }),
        this.NOTIFICATION_TIMEOUT_MS,
        `No answer from the issuer within ${this.NOTIFICATION_TIMEOUT_MS} ms`,
      )
      return { result: { status: 'sent', event }, timedOut: false }
    } catch (error) {
      const reason = this.notificationErrorReason(error)
      agentReq.agent.config.logger.warn(
        `[OpenId4VCI] Failed to send '${event}' notification to the issuer for '${credentialConfigurationId}': ${reason}`,
        { notificationId, credentialIssuer: metadata.credentialIssuer.credential_issuer },
      )
      return { result: { status: 'failed', event, reason }, timedOut: error instanceof NotificationTimeoutError }
    }
  }

  /**
   * The error message, plus the issuer's HTTP status and OAuth error code when the issuer
   * rejected the notification (e.g. `HTTP 400 invalid_notification_id`).
   */
  private notificationErrorReason(error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    const { response } = (error ?? {}) as {
      response?: {
        response?: { status?: number }
        notificationErrorResponseResult?: { success: boolean; data?: { error?: string } }
      }
    }
    const status = response?.response?.status
    const code = response?.notificationErrorResponseResult?.data?.error
    const detail = [status && `HTTP ${status}`, code].filter(Boolean).join(' ')
    return detail ? `${message}: ${detail}` : message
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new NotificationTimeoutError(message)), timeoutMs)
    })
    try {
      return await Promise.race([promise, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  private async initiateAuthorization(
    agentReq: Req,
    resolvedCredentialOffer: OpenId4VciResolvedCredentialOffer,
    credentialsToRequest: string[],
  ) {
    const grants = resolvedCredentialOffer.credentialOfferPayload.grants

    // 👉 Handle Pre-Authorized Code Grant
    if (grants?.[preAuthorizedCodeGrantIdentifier]) {
      const preAuthorizedCode = grants[preAuthorizedCodeGrantIdentifier]['pre-authorized_code']
      return {
        authorizationFlow: 'PreAuthorized' as const,
        preAuthorizedCode,
      }
    }

    // 👉 Handle Authorization Code Grant
    if (grants?.[authorizationCodeGrantIdentifier]) {
      const scope = Object.entries(resolvedCredentialOffer.offeredCredentialConfigurations)
        .map(([id, val]) => (credentialsToRequest.includes(id) ? val.scope : undefined))
        .filter((v): v is string => Boolean(v))

      const resolved = await agentReq.agent.modules.openid4vc.holder.resolveOpenId4VciAuthorizationRequest(
        resolvedCredentialOffer,
        {
          clientId: this.HOLDER_CLIENT_ID,
          redirectUri: this.HOLDER_REDIRECT,
          scope,
        },
      )

      // 👉 Support Presentation During Issuance flow
      if (resolved.authorizationFlow === OpenId4VciAuthorizationFlow.PresentationDuringIssuance) {
        return {
          ...resolved,
          authorizationFlow: 'PresentationDuringIssuance' as const,
        }
      }

      return {
        ...resolved,
        authorizationFlow: 'Oauth2Redirect' as const,
      } as any
    }

    // ❌ Unsupported grant
    throw new Error('Unsupported grant type')
  }

  public async resolveProofRequest(agentReq: Req, body: ResolveProofRequest) {
    const resolved = await agentReq.agent.modules.openid4vc.holder.resolveOpenId4VpAuthorizationRequest(
      body.proofRequestUri,
      body.options,
    )
    this.omitPendingIssuerCredentials(resolved)
    return resolved as any
  }

  /** Keeps credentials with pending issuer trust out of what is offered to the caller. */
  private omitPendingIssuerCredentials(resolved: any): void {
    if (resolved?.dcql?.queryResult) {
      resolved.dcql.queryResult = filterPendingIssuerCredentialsFromDcql(resolved.dcql.queryResult)
    }
    if (resolved?.presentationExchange?.credentialsForRequest) {
      resolved.presentationExchange.credentialsForRequest = filterPendingIssuerCredentialsFromPex(
        resolved.presentationExchange.credentialsForRequest,
      )
    }
  }

  public async acceptPresentationRequest(agentReq: Req, body: AcceptProofRequest) {
    const resolved = await agentReq.agent.modules.openid4vc.holder.resolveOpenId4VpAuthorizationRequest(
      body.proofRequestUri,
      body.options,
    )
    this.omitPendingIssuerCredentials(resolved)

    let acceptOptions: any = {
      authorizationRequestPayload: resolved.authorizationRequestPayload,
      origin: body.options?.origin,
    }

    if (resolved.dcql) {
      assertDcqlSelectionResponseCompatibility(body.selectedCredentials, resolved.authorizationRequestPayload)

      const queryResult = resolved.dcql.queryResult
      const autoSelection = await this.selectOrBadRequest(() =>
        agentReq.agent.modules.openid4vc.holder.selectCredentialsForDcqlRequest(
          restrictDcqlQueryResultToSelection(queryResult, body.selectedCredentials),
        ),
      )
      acceptOptions.dcql = {
        credentials: applyDcqlSelection(resolved.dcql.queryResult, autoSelection, body.selectedCredentials),
      }
    } else if (resolved.presentationExchange) {
      const credentialsForRequest = resolved.presentationExchange.credentialsForRequest
      const autoSelection = await this.selectOrBadRequest(() =>
        agentReq.agent.modules.openid4vc.holder.selectCredentialsForPresentationExchangeRequest(credentialsForRequest),
      )
      acceptOptions.presentationExchange = {
        credentials: applyPresentationExchangeSelection(
          resolved.presentationExchange.credentialsForRequest,
          autoSelection,
          body.selectedCredentials,
          resolved.presentationExchange.definition as Parameters<typeof applyPresentationExchangeSelection>[3],
        ),
      }
    } else {
      throw new Error('Missing DCQL or Presentation Exchange on request')
    }

    const submissionResult =
      await agentReq.agent.modules.openid4vc.holder.acceptOpenId4VpAuthorizationRequest(acceptOptions)
    if (submissionResult.serverResponse) {
      const { serverResponse, ...rest } = submissionResult

      return {
        ...serverResponse,
        body: rest,
        // The verifier's own response body; `body` above is the holder's submission, kept for existing clients.
        verifierResponse: serverResponse.body,
      } as any
    }
    return {
      status: 200,
      body: submissionResult,
    } as any
  }

  /** Credo's credential selection; a request the wallet's credentials cannot satisfy is the caller's error, not ours. */
  private async selectOrBadRequest<T>(select: () => T | Promise<T>): Promise<T> {
    try {
      return await select()
    } catch (error) {
      // Credo raises a DcqlError when a DCQL query cannot be satisfied, and a CredoError for Presentation Exchange.
      if (
        error instanceof DcqlError ||
        (error instanceof Error && error.message.startsWith('Could not find the required credentials'))
      ) {
        throw new BadRequestError(error.message)
      }
      throw error
    }
  }

  public async deleteCredential(agentReq: Req, { credentialId, credentialType }: DeleteCredentialBody) {
    if (credentialType === CredentialType.W3C_VC) {
      const v2Record = await agentReq.agent.genericRecords.findById(credentialId)
      if (v2Record?.getTags()[LDP_VC_V2_RECORD_TAG] === 'true') {
        return await agentReq.agent.genericRecords.deleteById(credentialId)
      }

      const w3cCredentialService = await agentReq.agent.dependencyManager.resolve(W3cCredentialService)
      // const w3cV2CredentialService = await agentReq.agent.dependencyManager.resolve(W3cV2CredentialService)

      try {
        return await w3cCredentialService.removeCredentialRecord(agentReq.agent.context, credentialId)
      } catch (error) {
        /* 
        // W3C V2.0 Support
        return await w3cV2CredentialService.removeCredentialRecord(agentReq.agent.context, credentialId)
        */
        throw error
      }
    } else if (credentialType === CredentialType.SD_JWT) {
      const sdJwtRecord = await agentReq.agent.sdJwtVc.getById(credentialId)
      if (sdJwtRecord) {
        return await agentReq.agent.sdJwtVc.deleteById(credentialId)
      }
      throw new Error(`Credential with id ${credentialId} not found`)
    } else if (credentialType === CredentialType.MSO_MDOC) {
      const mdocRecord = await agentReq.agent.mdoc.getById(credentialId)
      if (mdocRecord) {
        return await agentReq.agent.mdoc.deleteById(credentialId)
      }
      throw new Error(`Credential with id ${credentialId} not found`)
    } else {
      throw new Error(`Unsupported credential type: ${credentialType}`)
    }
  }

  /**
   * Accept a credential whose issuer is not trusted (or could not be checked). Until it is accepted, the credential is
   * kept out of automatic presentation selection. Trusted credentials are already accepted when received.
   */
  public async acceptCredentialIssuerTrust(agentReq: Req, { credentialId }: DeleteCredentialBody) {
    const record = await this.findCredentialRecord(agentReq, credentialId)
    if (!record) {
      throw new NotFoundError(`Credential with id ${credentialId} not found`)
    }

    if (!isIssuerTrustPending(record)) {
      const state = getIssuerTrust(record)
      if (state === undefined) {
        throw new BadRequestError(`Credential with id ${credentialId} has no recorded issuer trust state`)
      }
      return {
        ...JsonTransformer.toJSON(record),
        tags: record.getTags ? record.getTags() : (record as any).tags,
        issuerTrust: state,
        issuerTrustAccepted: true,
      }
    }

    markIssuerTrustAccepted(record)
    await this.persistCredentialRecord(agentReq, record)

    return {
      ...JsonTransformer.toJSON(record),
      tags: record.getTags ? record.getTags() : (record as any).tags,
      issuerTrust: getIssuerTrust(record),
      issuerTrustAccepted: true,
    }
  }

  private async findCredentialRecord(agentReq: Req, credentialId: string): Promise<any | undefined> {
    const agent = agentReq.agent as any
    try {
      return await agent.w3cCredentials.getById(credentialId)
    } catch {
      // not a W3C 1.1 record
    }
    try {
      return await agent.sdJwtVc.getById(credentialId)
    } catch {
      // not an SD-JWT record
    }
    try {
      return await agent.w3cV2Credentials.getById(credentialId)
    } catch {
      // not a W3C 2.0 record
    }
    return (await agent.genericRecords.findById(credentialId)) ?? undefined
  }

  private async persistCredentialRecord(agentReq: Req, record: any): Promise<void> {
    const agent = agentReq.agent as any
    if (record instanceof W3cCredentialRecord) {
      await agent.dependencyManager.resolve(W3cCredentialRepository).update(agent.context, record)
      return
    }
    if (record instanceof SdJwtVcRecord) {
      await agent.sdJwtVc.update(record)
      return
    }
    if (record instanceof W3cV2CredentialRecord) {
      await agent.dependencyManager.resolve(W3cV2CredentialRepository).update(agent.context, record)
      return
    }
    if (record instanceof GenericRecord) {
      await agent.genericRecords.update(record)
    }
  }

  public async decodeSdJwt(agentReq: Req, body: { jwt: string }) {
    const sdJwt = agentReq.agent.sdJwtVc.fromCompact(body.jwt)
    return sdJwt as any
  }
}
export const holderService = new HolderService()
