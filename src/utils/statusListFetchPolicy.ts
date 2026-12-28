import { AsyncLocalStorage } from 'node:async_hooks'

import { getAllowedStatusListOrigins } from './bitstringStatusVerifier'

export const STATUS_LIST_DESTINATION_NOT_ALLOWED = 'Status list destination is not allowed'

const restricted = new AsyncLocalStorage<boolean>()

/**
 * Wraps the agent's fetch. Inside `withRestrictedStatusListFetches`, a request is made only to an allowed
 * status list origin (`STATUS_LIST_SERVER_URL`, `STATUS_LIST_ALLOWED_ORIGINS`) and redirects are refused.
 * Every other request is passed through unchanged.
 */
export function guardStatusListFetches(fetchImpl: typeof fetch): typeof fetch {
  const guarded = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (!restricted.getStore()) return fetchImpl(input, init)

    const url = new URL(input instanceof Request ? input.url : input)
    if (!getAllowedStatusListOrigins().includes(url.origin)) {
      throw new Error(STATUS_LIST_DESTINATION_NOT_ALLOWED)
    }
    return fetchImpl(input, { ...init, redirect: 'error' })
  }
  return guarded as typeof fetch
}

/** For fetches whose destination comes from a caller supplied credential */
export function withRestrictedStatusListFetches<T>(callback: () => Promise<T>): Promise<T> {
  return restricted.run(true, callback)
}
