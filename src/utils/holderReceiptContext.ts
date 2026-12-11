import type { IssuerTrustState } from './issuerTrustTypes'

import { parseDid } from '@credo-ts/core'
import { AsyncLocalStorage } from 'node:async_hooks'

interface HolderReceiptStore {
  /** Trust decisions made by the DID trust list hook while the credential was being received. */
  decisions: Map<string, IssuerTrustState>
}

const storage = new AsyncLocalStorage<HolderReceiptStore>()

/**
 * Runs `callback` as the holder receiving credentials. Inside this scope the DID trust list hook records the issuer
 * trust state instead of rejecting an untrusted issuer, so the credential can be stored and the holder can decide.
 * Verification outside this scope (explicit `/agent/credential/verify`, OpenID4VP and DIDComm verifiers) is unchanged.
 */
export function runInHolderReceiptContext<T>(callback: () => Promise<T>): Promise<T> {
  return storage.run({ decisions: new Map() }, callback)
}

export function isHolderReceiptContext(): boolean {
  return storage.getStore() !== undefined
}

/**
 * Whether an untrusted issuer may be stored and offered to the holder for a decision. `TRUST_LIST_HOLDER_POLICY=reject`
 * keeps the old behaviour of refusing the credential at receipt.
 */
export function isHolderReceiptLenient(): boolean {
  return isHolderReceiptContext() && process.env.TRUST_LIST_HOLDER_POLICY !== 'reject'
}

export function recordIssuerTrustDecision(didUrl: string, state: IssuerTrustState): void {
  const store = storage.getStore()
  if (!store) return
  const did = normalizedDid(didUrl)
  if (did) store.decisions.set(did, state)
}

/** The trust state the hook recorded for `didUrl` during the current receipt, if any. */
export function recordedIssuerTrust(didUrl: string): IssuerTrustState | undefined {
  const store = storage.getStore()
  if (!store) return undefined
  const did = normalizedDid(didUrl)
  return did ? store.decisions.get(did) : undefined
}

function normalizedDid(didUrl: string): string | undefined {
  try {
    return parseDid(didUrl).did
  } catch {
    return undefined
  }
}
