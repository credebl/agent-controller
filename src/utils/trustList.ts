import type { IssuerTrustState } from './issuerTrustTypes'
import type {
  AgentContext,
  GetTrustedIssuersForVerification,
  TrustedIssuerDid,
  TrustedIssuersForVerificationResult,
  VerificationSigner,
} from '@credo-ts/core'

import { LogLevel, parseDid } from '@credo-ts/core'

import { AuthTypes, getAuthType } from './auth'
import { checkDidTrust } from './helpers'
import { isHolderReceiptLenient, recordIssuerTrustDecision } from './holderReceiptContext'
import { TsLogger } from './logger'
import { tenantIdFromContextCorrelationId } from './tenantContext'

const logger = new TsLogger(LogLevel.Info)

/**
 * The trust list served at `TRUST_LIST_URL` (NoAuth). Either the original array of trusted CA certificates, or an object
 * that also lists the DIDs trusted as credential issuers.
 */
export interface TrustList {
  certificates: string[]
  /** `undefined` when the trust list has no `dids` member, for example the original array form. */
  dids?: string[]
}

/**
 * Verification types whose DID signer is a credential issuer. Other DID-signed objects (signed authorization requests,
 * client attestations, issuer metadata) are not credentials, so the issuer trust list does not apply to them.
 */
const CREDENTIAL_VERIFICATION_TYPES = new Set(['credential', 'openId4VpCredential'])

export function parseTrustList(data: unknown): TrustList {
  if (Array.isArray(data)) {
    return { certificates: data.filter((entry): entry is string => typeof entry === 'string') }
  }

  if (data && typeof data === 'object') {
    const { certificates, dids } = data as { certificates?: unknown; dids?: unknown }
    if (certificates !== undefined && !Array.isArray(certificates)) {
      throw new Error('[parseTrustList] trust list "certificates" must be an array')
    }
    if (dids !== undefined && !Array.isArray(dids)) {
      throw new Error('[parseTrustList] trust list "dids" must be an array')
    }

    return {
      certificates: (certificates ?? []).filter((entry): entry is string => typeof entry === 'string'),
      ...(dids !== undefined ? { dids: validTrustedDids(dids) } : {}),
    }
  }

  throw new Error('[parseTrustList] trust list must be an array of certificates or an object')
}

/** Keeps the entries that are DIDs. A DID URL is reduced to its DID, which is what Credo compares against. */
function validTrustedDids(entries: unknown[]): string[] {
  const dids: string[] = []
  for (const entry of entries) {
    try {
      if (typeof entry !== 'string') throw new Error('not a string')
      dids.push(parseDid(entry).did)
    } catch {
      logger.warn(`[parseTrustList] ignoring trust list entry that is not a DID: ${JSON.stringify(entry)}`)
    }
  }
  return dids
}

const DEFAULT_TRUST_LIST_TIMEOUT_MS = 10_000

function trustListTimeoutMs(): number {
  const configured = Number(process.env.TRUST_LIST_TIMEOUT_MS ?? DEFAULT_TRUST_LIST_TIMEOUT_MS)
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TRUST_LIST_TIMEOUT_MS
}

export async function fetchTrustList(): Promise<TrustList> {
  const trustListUrl = process.env.TRUST_LIST_URL
  if (!trustListUrl) throw new Error('[fetchTrustList] TRUST_LIST_URL is not configured')

  logger.info(`[fetchTrustList] fetching trust list from: ${trustListUrl}`)
  const timeout = trustListTimeoutMs()
  let response: Response
  try {
    // A trust list that accepts the connection but never responds must not hold verification forever.
    response = await fetch(trustListUrl, { signal: AbortSignal.timeout(timeout) })
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error(`[fetchTrustList] trust list request timed out after ${timeout}ms`)
    }
    throw error
  }
  if (!response.ok) {
    throw new Error(`[fetchTrustList] failed to fetch trust list: HTTP ${response.status}`)
  }

  return parseTrustList(await response.json())
}

/** `TRUST_LIST_DIDS_ENABLED=true` turns on the DID issuer trust list. Without it DID-signed credentials are not checked. */
export function isDidTrustListEnabled(): boolean {
  return process.env.TRUST_LIST_DIDS_ENABLED === 'true'
}

function isProduction(): boolean {
  const nodeEnv = process.env.NODE_ENV?.toUpperCase()
  return nodeEnv === 'PROD' || nodeEnv === 'PRODUCTION'
}

/**
 * Whether a failed DID trust list lookup may skip the check. Skipping trusts every DID, so unlike the X.509 fallback
 * (which falls back to the agent's own trusted certificates) it is never allowed in production.
 */
function allowsDidTrustListFallback(): boolean {
  return process.env.ALLOW_TRUST_LIST_FALLBACK === 'true' && !isProduction()
}

const trustNothing: TrustedIssuersForVerificationResult = { trustedIssuers: [] }

function trustDids(dids: string[]): TrustedIssuersForVerificationResult<TrustedIssuerDid> {
  return { trustedIssuers: dids.map((did) => ({ method: 'did', issuance: did })) }
}

interface DidTrustEvaluation {
  state: IssuerTrustState
  result: TrustedIssuersForVerificationResult
}

/** The DID issuers trusted for a credential signed by `didUrl`, from the trust list or the trust service. */
async function evaluateDidTrust(
  agentContext: AgentContext,
  didUrl: string,
  isDedicated: boolean,
): Promise<DidTrustEvaluation> {
  if (getAuthType() === AuthTypes.ClientAuth) {
    const did = parseDid(didUrl).did
    // The trust service matches one DID at a time, scoped to the tenant.
    const tenantId = tenantIdFromContextCorrelationId(agentContext.contextCorrelationId)
    const trusted = await checkDidTrust(did, isDedicated, tenantId)
    return { state: trusted ? 'trusted' : 'untrusted', result: trusted ? trustDids([did]) : trustNothing }
  }

  const { dids } = await fetchTrustList()
  if (!dids) {
    throw new Error(
      '[resolveTrustedDidIssuers] TRUST_LIST_DIDS_ENABLED is set, but the trust list has no "dids" member',
    )
  }
  const did = parseDid(didUrl).did
  return { state: dids.includes(did) ? 'trusted' : 'untrusted', result: trustDids(dids) }
}

/**
 * Credo's `getTrustedIssuersForVerification` hook. It only decides on DID signers of credentials; everything else
 * returns `undefined` so the X.509 `getTrustedCertificatesForVerification` hook keeps handling certificate chains.
 *
 * For a DID-signed credential, with the DID trust list enabled, the signer must be in the trust list. If the trust list
 * cannot be read, nothing is trusted, unless `ALLOW_TRUST_LIST_FALLBACK=true` outside production.
 *
 * When the holder is receiving a credential (inside {@link runInHolderReceiptContext}) and
 * `TRUST_LIST_HOLDER_POLICY` is not `reject`, the decision is recorded on the credential instead of rejecting it, so
 * the holder can accept or reject it. Verification outside receipt stays strict.
 */
export function createDidTrustListHook(options: {
  isDedicated: boolean
}): GetTrustedIssuersForVerification<VerificationSigner, { type: string }> {
  return async (agentContext, { signer, verification }) => {
    if (signer.method !== 'did' || !CREDENTIAL_VERIFICATION_TYPES.has(verification.type)) return undefined
    if (!isDidTrustListEnabled()) return undefined

    const lenientReceipt = isHolderReceiptLenient()

    try {
      const { state, result } = await evaluateDidTrust(agentContext, signer.didUrl, options.isDedicated)
      if (lenientReceipt) {
        recordIssuerTrustDecision(signer.didUrl, state)
        return undefined
      }
      return result
    } catch (error) {
      if (lenientReceipt) {
        recordIssuerTrustDecision(signer.didUrl, 'unknown')
        agentContext.config.logger.warn(
          '[didTrustList] DID trust list lookup failed while receiving a credential, storing it with an unknown issuer',
          { error: error instanceof Error ? error.message : String(error) },
        )
        return undefined
      }

      if (allowsDidTrustListFallback()) {
        agentContext.config.logger.warn(
          '[didTrustList] DID trust list lookup failed, accepting the DID signer (ALLOW_TRUST_LIST_FALLBACK=true outside production)',
          { error: error instanceof Error ? error.message : String(error) },
        )
        return undefined
      }

      agentContext.config.logger.error('[didTrustList] DID trust list lookup failed, rejecting the DID signer', {
        error: error instanceof Error ? error.message : String(error),
      })
      return trustNothing
    }
  }
}
