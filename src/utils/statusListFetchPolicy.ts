import { AsyncLocalStorage } from 'node:async_hooks'

import { getAllowedStatusListOrigins } from './bitstringStatusVerifier'

export const STATUS_LIST_DESTINATION_NOT_ALLOWED = 'Status list destination is not allowed'

// The media type Credo asks for when it downloads the status list of an SD-JWT VC
const STATUS_LIST_MEDIA_TYPE = 'application/statuslist+jwt'
// Covers the whole request. Credo stops its own timer once the response headers arrive
const STATUS_LIST_TIMEOUT_MS = 10000

const restricted = new AsyncLocalStorage<boolean>()

/**
 * Wraps the agent's fetch. Inside `withRestrictedStatusListFetches`, a status list is requested only from an
 * allowed origin (`STATUS_LIST_SERVER_URL`, `STATUS_LIST_ALLOWED_ORIGINS`), without following redirects and
 * within a time limit. Every other request is passed through unchanged, in particular CRL downloads: Credo
 * accepts a certificate whose CRL it cannot fetch, so refusing one would skip the revocation check.
 */
export function guardStatusListFetches(fetchImpl: typeof fetch): typeof fetch {
  const guarded = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (!restricted.getStore() || !isStatusListRequest(input, init)) return fetchImpl(input, init)

    const url = new URL(input instanceof Request ? input.url : input)
    if (!getAllowedStatusListOrigins().includes(url.origin)) {
      return Promise.reject(new Error(STATUS_LIST_DESTINATION_NOT_ALLOWED))
    }

    const timeout = AbortSignal.timeout(STATUS_LIST_TIMEOUT_MS)
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout
    return fetchImpl(input, { ...init, redirect: 'error', signal })
  }
  return guarded as typeof fetch
}

function isStatusListRequest(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): boolean {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  return headers.get('accept') === STATUS_LIST_MEDIA_TYPE
}

/** For verification of a caller supplied credential, which names the status list destination */
export function withRestrictedStatusListFetches<T>(callback: () => Promise<T>): Promise<T> {
  return restricted.run(true, callback)
}
