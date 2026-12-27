import { getX509CertsByUrl } from '../oid4vc-agent'

const TRUST_LIST_URL = 'https://trust.example.com/trusted-certs.json'
const originalFetch = globalThis.fetch
const originalTrustListUrl = process.env.TRUST_LIST_URL

function mockFetch(status: number, body: string): void {
  globalThis.fetch = (async () =>
    new Response(body, { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
}

function mockFetchFailure(error: Error): void {
  globalThis.fetch = (async () => {
    throw error
  }) as unknown as typeof fetch
}

describe('getX509CertsByUrl', () => {
  beforeEach(() => {
    process.env.TRUST_LIST_URL = TRUST_LIST_URL
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  afterAll(() => {
    if (originalTrustListUrl === undefined) {
      delete process.env.TRUST_LIST_URL
    } else {
      process.env.TRUST_LIST_URL = originalTrustListUrl
    }
  })

  it('returns the certificates from a valid trust list', async () => {
    const certs = ['-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----']
    mockFetch(200, JSON.stringify(certs))

    await expect(getX509CertsByUrl()).resolves.toEqual(certs)
  })

  it('names TRUST_LIST_URL when the trust list body is empty', async () => {
    mockFetch(200, '')

    const error = await getX509CertsByUrl().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('TRUST_LIST_URL')
    expect((error as Error).message).toContain(TRUST_LIST_URL)
    expect((error as Error).message).toContain('empty')
    expect((error as Error).message).not.toContain('Unexpected end of JSON input')
  })

  it('names TRUST_LIST_URL when the trust list body is only whitespace', async () => {
    mockFetch(200, '  \n')

    await expect(getX509CertsByUrl()).rejects.toThrow(/TRUST_LIST_URL.*empty/i)
  })

  it('names TRUST_LIST_URL when the trust list body is not valid JSON', async () => {
    mockFetch(200, 'not json')

    const error = await getX509CertsByUrl().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(TRUST_LIST_URL)
    expect((error as Error).message).toContain('not valid JSON')
  })

  it('names TRUST_LIST_URL when the trust list is not an array', async () => {
    mockFetch(200, JSON.stringify({ certificates: [] }))

    await expect(getX509CertsByUrl()).rejects.toThrow(
      `TRUST_LIST_URL (${TRUST_LIST_URL}) is not a JSON array of certificate strings`,
    )
  })

  it('names TRUST_LIST_URL when the trust list array is empty', async () => {
    mockFetch(200, JSON.stringify([]))

    await expect(getX509CertsByUrl()).rejects.toThrow(`TRUST_LIST_URL (${TRUST_LIST_URL}) is empty`)
  })

  it('rejects a trust list with non-string entries', async () => {
    mockFetch(200, JSON.stringify([{ pem: 'cert' }]))

    await expect(getX509CertsByUrl()).rejects.toThrow(
      `TRUST_LIST_URL (${TRUST_LIST_URL}) is not a JSON array of certificate strings`,
    )
  })

  it('names TRUST_LIST_URL when the server returns an HTTP error', async () => {
    mockFetch(404, '')

    await expect(getX509CertsByUrl()).rejects.toThrow(
      `TRUST_LIST_URL (${TRUST_LIST_URL}) could not be fetched: HTTP 404`,
    )
  })

  it('reports an HTTP error without reading the response body', async () => {
    const response = new Response('error page', { status: 503 })
    globalThis.fetch = (async () => response) as unknown as typeof fetch

    await expect(getX509CertsByUrl()).rejects.toThrow('could not be fetched: HTTP 503')
    expect(response.bodyUsed).toBe(false)
  })

  it('names TRUST_LIST_URL when the connection drops while reading the body', async () => {
    const response = new Response('[')
    response.text = async () => {
      throw new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } })
    }
    globalThis.fetch = (async () => response) as unknown as typeof fetch

    await expect(getX509CertsByUrl()).rejects.toThrow(
      `TRUST_LIST_URL (${TRUST_LIST_URL}) could not be fetched: UND_ERR_SOCKET`,
    )
  })

  it('names TRUST_LIST_URL and the error code when the server is unreachable', async () => {
    mockFetchFailure(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }))

    await expect(getX509CertsByUrl()).rejects.toThrow(
      `TRUST_LIST_URL (${TRUST_LIST_URL}) could not be fetched: ENOTFOUND`,
    )
  })

  it('names TRUST_LIST_URL when it is not a valid URL', async () => {
    process.env.TRUST_LIST_URL = 'not a url'

    await expect(getX509CertsByUrl()).rejects.toThrow('TRUST_LIST_URL is not a valid URL')
  })

  it.each([
    ['an empty list', () => mockFetch(200, '[]')],
    ['an HTTP error', () => mockFetch(403, '')],
    ['a fetch error', () => mockFetchFailure(new TypeError(`Failed to fetch ${process.env.TRUST_LIST_URL}`))],
  ])('leaves credentials and the query string out of the error for %s', async (_case, mock) => {
    process.env.TRUST_LIST_URL = 'https://user:pass-secret@trust.example.com/trusted-certs.json?token=query-secret#part'
    mock()

    const error = (await getX509CertsByUrl().catch((e: unknown) => e)) as Error
    expect(error.message).toContain(`TRUST_LIST_URL (${TRUST_LIST_URL})`)
    expect(error.message).not.toContain('secret')
    expect(error.cause).toBeUndefined()
  })
})
