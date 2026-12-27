import { getX509CertsByUrl } from '../oid4vc-agent'

const TRUST_LIST_URL = 'https://trust.example.com/trusted-certs.json'
const originalFetch = globalThis.fetch
const originalTrustListUrl = process.env.TRUST_LIST_URL

function mockFetch(status: number, body: string): void {
  globalThis.fetch = (async () =>
    new Response(body, { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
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

    await expect(getX509CertsByUrl()).rejects.toThrow(new RegExp(`TRUST_LIST_URL.*${TRUST_LIST_URL}.*empty or invalid`))
  })

  it('names TRUST_LIST_URL when the trust list array is empty', async () => {
    mockFetch(200, JSON.stringify([]))

    await expect(getX509CertsByUrl()).rejects.toThrow(/TRUST_LIST_URL.*empty or invalid/i)
  })

  it('rejects a trust list with non-string entries', async () => {
    mockFetch(200, JSON.stringify([{ pem: 'cert' }]))

    await expect(getX509CertsByUrl()).rejects.toThrow(/TRUST_LIST_URL.*invalid/i)
  })

  it('reports a failed HTTP fetch', async () => {
    mockFetch(404, '')

    await expect(getX509CertsByUrl()).rejects.toThrow('HTTP 404')
  })
})
