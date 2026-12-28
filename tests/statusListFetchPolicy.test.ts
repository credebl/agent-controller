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

describe('guardStatusListFetches', () => {
  it('passes other requests through unchanged', async () => {
    await guarded('http://10.0.0.1/anything')

    expect(fetchMock).toHaveBeenCalledWith('http://10.0.0.1/anything', undefined)
  })

  it('refuses a destination that is not allowed while restricted', async () => {
    await expect(withRestrictedStatusListFetches(() => guarded('http://10.0.0.1/list'))).rejects.toThrow(
      STATUS_LIST_DESTINATION_NOT_ALLOWED,
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses redirects from an allowed destination', async () => {
    await withRestrictedStatusListFetches(() => guarded('https://status.example.com/list'))

    expect(fetchMock).toHaveBeenCalledWith('https://status.example.com/list', { redirect: 'error' })
  })
})
