import type { IssuerTrustState } from './issuerTrustTypes'
import type { AgentContext } from '@credo-ts/core'

import {
  SdJwtVcRecord,
  SdJwtVcRepository,
  W3cCredentialRecord,
  W3cCredentialRepository,
  W3cV2CredentialRecord,
  W3cV2CredentialRepository,
  parseDid,
} from '@credo-ts/core'

import { recordedIssuerTrust } from './holderReceiptContext'
import { ISSUER_TRUST_ACCEPTED_TAG, ISSUER_TRUST_TAG } from './issuerTrustTypes'

type StoredCredentialRecord = SdJwtVcRecord | W3cCredentialRecord | W3cV2CredentialRecord

function tagsOf(record: unknown): Record<string, unknown> {
  const candidate = record as { getTags?: () => Record<string, unknown>; tags?: Record<string, unknown> } | undefined
  if (!candidate) return {}
  const tags = typeof candidate.getTags === 'function' ? candidate.getTags() : candidate.tags
  return tags && typeof tags === 'object' ? tags : {}
}

function didOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    return parseDid(value).did
  } catch {
    return undefined
  }
}

function issuerDidFromCredential(credential: unknown): string | undefined {
  if (!credential || typeof credential !== 'object') return undefined
  const issuer = (credential as { issuer?: unknown }).issuer
  if (typeof issuer === 'string') return didOrUndefined(issuer)
  if (issuer && typeof issuer === 'object') {
    const id = (issuer as { id?: unknown }).id
    return didOrUndefined(id)
  }
  return undefined
}

/**
 * The DID that issued a stored credential record, when it has a DID issuer. X.509 (x5c) signers and `mso_mdoc`
 * records have no DID issuer and return `undefined`.
 */
export function getCredentialIssuerDid(record: unknown): string | undefined {
  if (!record || typeof record !== 'object') return undefined
  const candidate = record as Record<string, any>

  // VCDM 2.0 `ldp_vc` credentials are kept in generic records; the credential itself is in `content.credentials`.
  const genericCredentials = candidate.content?.credentials
  if (Array.isArray(genericCredentials)) return issuerDidFromCredential(genericCredentials[0])

  const firstCredential = candidate.firstCredential
  if (!firstCredential) return issuerDidFromCredential(candidate)

  // Credo's W3C 1.1 records expose the issuer as `issuerId`.
  const issuerId = didOrUndefined(firstCredential.issuerId)
  if (issuerId) return issuerId

  // SD-JWT / W3C V2 records expose an issuer object (`{ method, didUrl }`).
  const issuer = firstCredential.issuer
  if (issuer && typeof issuer === 'object') {
    if ((issuer as { method?: unknown }).method === 'x5c') return undefined
    const didUrl = didOrUndefined((issuer as { didUrl?: unknown }).didUrl)
    if (didUrl) return didUrl
    const id = didOrUndefined((issuer as { id?: unknown }).id)
    if (id) return id
  }
  if (typeof issuer === 'string') return didOrUndefined(issuer)

  const resolvedCredential = firstCredential.resolvedCredential
  const resolvedIssuer = resolvedCredential?.issuerId ?? resolvedCredential?.issuer
  if (typeof resolvedIssuer === 'string') return didOrUndefined(resolvedIssuer)
  if (resolvedIssuer && typeof resolvedIssuer === 'object') {
    return didOrUndefined((resolvedIssuer as { id?: unknown }).id)
  }

  return issuerDidFromCredential(firstCredential)
}

export function getIssuerTrust(record: unknown): IssuerTrustState | undefined {
  const value = tagsOf(record)[ISSUER_TRUST_TAG]
  return value === 'trusted' || value === 'untrusted' || value === 'unknown' ? value : undefined
}

/** Whether the holder has explicitly accepted a credential whose issuer is not trusted. */
export function isIssuerTrustAccepted(record: unknown): boolean {
  return String(tagsOf(record)[ISSUER_TRUST_ACCEPTED_TAG]) === 'true'
}

/** A received credential whose issuer is not trusted (or could not be checked) and that was not accepted yet. */
export function isIssuerTrustPending(record: unknown): boolean {
  const state = getIssuerTrust(record)
  return (state === 'untrusted' || state === 'unknown') && !isIssuerTrustAccepted(record)
}

/**
 * Credentials whose issuer is untrusted (or could not be checked) are kept out of automatic and manual presentation
 * selection until the holder accepts them.
 */
export function isCredentialBlockedForPresentation(record: unknown): boolean {
  return isIssuerTrustPending(record)
}

export interface IssuerTrustSummary {
  issuerTrust: IssuerTrustState
  issuerTrustAccepted: boolean
  issuerTrustPending: boolean
}

/** The trust state to expose to wallet clients, or `undefined` when the credential has no recorded state. */
export function getIssuerTrustSummary(record: unknown): IssuerTrustSummary | undefined {
  const issuerTrust = getIssuerTrust(record)
  if (!issuerTrust) return undefined
  return {
    issuerTrust,
    issuerTrustAccepted: isIssuerTrustAccepted(record),
    issuerTrustPending: isIssuerTrustPending(record),
  }
}

/** Records the trust state on a credential record. A trusted issuer is accepted automatically. */
export function tagIssuerTrust(record: unknown, state: IssuerTrustState): void {
  const target = record as { setTags?: (tags: Record<string, string>) => void }
  if (typeof target?.setTags !== 'function') return

  target.setTags({
    [ISSUER_TRUST_TAG]: state,
    [ISSUER_TRUST_ACCEPTED_TAG]: state === 'trusted' || isIssuerTrustAccepted(record) ? 'true' : 'false',
  })
}

export function markIssuerTrustAccepted(record: unknown): void {
  const target = record as { setTags?: (tags: Record<string, string>) => void }
  if (typeof target?.setTags !== 'function') return
  target.setTags({ [ISSUER_TRUST_ACCEPTED_TAG]: 'true' })
}

/**
 * Tags records with the trust decisions the hook made while receiving them. Must run inside
 * {@link runInHolderReceiptContext}; issuers the hook did not check are left untouched.
 */
export function annotateRecordsFromReceipt<T>(records: T[]): T[] {
  for (const record of records) {
    const did = getCredentialIssuerDid(record)
    const state = did ? recordedIssuerTrust(did) : undefined
    if (state) tagIssuerTrust(record, state)
  }
  return records
}

function repositoryFor(agentContext: AgentContext, record: unknown) {
  if (record instanceof W3cCredentialRecord) {
    return agentContext.dependencyManager.resolve(W3cCredentialRepository)
  }
  if (record instanceof SdJwtVcRecord) {
    return agentContext.dependencyManager.resolve(SdJwtVcRepository)
  }
  if (record instanceof W3cV2CredentialRecord) {
    return agentContext.dependencyManager.resolve(W3cV2CredentialRepository)
  }
  return undefined
}

/** Persists the tags of a stored DID credential record. */
export async function persistRecordIssuerTrust(agentContext: AgentContext, record: unknown): Promise<void> {
  const repository = repositoryFor(agentContext, record)
  if (repository) {
    await repository.update(agentContext, record as never)
  }
}

/**
 * Annotates the credential records a DIDComm credential exchange just stored. `runInHolderReceiptContext` wraps the
 * format service call, so the trust decisions are still available here.
 */
export async function annotateDidCommCredentialExchange(
  agentContext: AgentContext,
  credentialExchangeRecord: { credentials?: Array<{ credentialRecordId?: string }> },
): Promise<void> {
  for (const { credentialRecordId } of credentialExchangeRecord.credentials ?? []) {
    if (!credentialRecordId) continue
    const record = await findStoredCredentialRecord(agentContext, credentialRecordId)
    if (!record) continue
    const did = getCredentialIssuerDid(record)
    const state = did ? recordedIssuerTrust(did) : undefined
    if (!state) continue
    tagIssuerTrust(record, state)
    await persistRecordIssuerTrust(agentContext, record)
  }
}

/**
 * Removes the credential records a DIDComm exchange stored, when they could not be annotated. A record without trust
 * tags would look like a legacy credential to the presentation filters and could be presented without acceptance.
 */
export async function deleteCredentialExchangeRecords(
  agentContext: AgentContext,
  credentialExchangeRecord: { credentials?: Array<{ credentialRecordId?: string }> },
): Promise<void> {
  for (const { credentialRecordId } of credentialExchangeRecord.credentials ?? []) {
    if (!credentialRecordId) continue
    const record = await findStoredCredentialRecord(agentContext, credentialRecordId)
    if (!record) continue
    const repository = repositoryFor(agentContext, record)
    if (!repository) continue
    try {
      await repository.deleteById(agentContext, record.id)
    } catch {
      // Keep the original annotation error; a failed delete must not hide it.
    }
  }
}

/** Finds a stored DID credential record by id across the record types the holder receives. */
export async function findStoredCredentialRecord(
  agentContext: AgentContext,
  credentialRecordId: string,
): Promise<StoredCredentialRecord | undefined> {
  const w3c = await agentContext.dependencyManager
    .resolve(W3cCredentialRepository)
    .findById(agentContext, credentialRecordId)
  if (w3c) return w3c

  const sdJwt = await agentContext.dependencyManager
    .resolve(SdJwtVcRepository)
    .findById(agentContext, credentialRecordId)
  if (sdJwt) return sdJwt

  const w3cV2 = await agentContext.dependencyManager
    .resolve(W3cV2CredentialRepository)
    .findById(agentContext, credentialRecordId)
  if (w3cV2) return w3cV2

  return undefined
}

type CredentialExchangeLike = { credentials?: Array<{ credentialRecordId?: string }> }

async function credentialExchangeRecords(
  agentContext: AgentContext,
  credentialExchangeRecord: CredentialExchangeLike,
): Promise<StoredCredentialRecord[]> {
  const records: StoredCredentialRecord[] = []
  for (const { credentialRecordId } of credentialExchangeRecord.credentials ?? []) {
    if (!credentialRecordId) continue
    const record = await findStoredCredentialRecord(agentContext, credentialRecordId)
    if (record) records.push(record)
  }
  return records
}

/** The trust state of the first stored credential of a DIDComm exchange, for DIDComm APIs and webhooks. */
export async function getCredentialExchangeIssuerTrust(
  agentContext: AgentContext,
  credentialExchangeRecord: CredentialExchangeLike,
): Promise<IssuerTrustSummary | undefined> {
  for (const record of await credentialExchangeRecords(agentContext, credentialExchangeRecord)) {
    const summary = getIssuerTrustSummary(record)
    if (summary) return summary
  }
  return undefined
}

/** Accepts the untrusted issuers of every stored credential in a DIDComm exchange. */
export async function acceptCredentialExchangeIssuerTrust(
  agentContext: AgentContext,
  credentialExchangeRecord: CredentialExchangeLike,
): Promise<IssuerTrustSummary | undefined> {
  let summary: IssuerTrustSummary | undefined
  for (const record of await credentialExchangeRecords(agentContext, credentialExchangeRecord)) {
    if (isIssuerTrustPending(record)) {
      markIssuerTrustAccepted(record)
      await persistRecordIssuerTrust(agentContext, record)
    }
    summary ??= getIssuerTrustSummary(record)
  }
  return summary
}
