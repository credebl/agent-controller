import type { Mock } from 'bun:test'

import {
  guardStatusListFetches,
  STATUS_LIST_DESTINATION_NOT_ALLOWED,
  withRestrictedStatusListFetches,
} from '../src/utils/statusListFetchPolicy'

jest.mock('../src/utils/bitstringStatusVerifier', () => ({
  getAllowedStatusListOrigins: () => ['https://status.example.com'],
}))

const fetchMock: Mock<() => Promise<Response>> = jest.fn(async () => new Response('ok'))
const guarded = guardStatusListFetches(fetchMock as unknown as typeof fetch)

beforeEach(() => fetchMock.mockClear())

const STATUS_LIST = { headers: { Accept: 'application/statuslist+jwt' } }

describe('guardStatusListFetches', () => {
  it('passes requests outside a restricted scope through unchanged', async () => {
    await guarded('http://10.0.0.1/list', STATUS_LIST)

    expect(fetchMock).toHaveBeenCalledWith('http://10.0.0.1/list', STATUS_LIST)
  })

  it('does not restrict other requests, such as CRL downloads, inside the scope', async () => {
    await withRestrictedStatusListFetches(() => guarded('http://crl.example.net/ca.crl'))

    expect(fetchMock).toHaveBeenCalledWith('http://crl.example.net/ca.crl', undefined)
  })

  it('refuses a status list destination that is not allowed', async () => {
    await expect(withRestrictedStatusListFetches(() => guarded('http://10.0.0.1/list', STATUS_LIST))).rejects.toThrow(
      STATUS_LIST_DESTINATION_NOT_ALLOWED,
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses redirects and sets a time limit for an allowed destination', async () => {
    await withRestrictedStatusListFetches(() => guarded('https://status.example.com/list', STATUS_LIST))

    expect(fetchMock).toHaveBeenCalledWith('https://status.example.com/list', {
      ...STATUS_LIST,
      redirect: 'error',
      signal: expect.any(AbortSignal),
    })
  })
})
