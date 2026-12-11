jest.mock('axios', () => {
  const post = jest.fn()
  return { __esModule: true, default: { post, isAxiosError: () => false } }
})
// helpers imports Credo for unrelated utilities; none of them are used here.
jest.mock('@credo-ts/core', () => ({ JsonEncoder: {}, JsonTransformer: {} }))
// constant.ts reads Askar's KeyAlgorithm enum; loading the native library is not needed here.
jest.mock('@openwallet-foundation/askar-nodejs', () => ({ KeyAlgorithm: {} }))

import axios from 'axios'

import { validateAuthConfig } from '../auth'
import { checkDidTrust, checkX509Certificates } from '../helpers'

const post = axios.post as jest.Mock
const TENANT_ID = '550e8400-e29b-41d4-a716-446655440000'
const DID = 'did:web:issuer.example.com'
// A JWT with a far-future `exp`, so the platform token cache accepts it.
const TOKEN = `x.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString('base64url')}.y`

describe('trust-service match requests (ClientAuth)', () => {
  const env = process.env

  beforeEach(() => {
    process.env = {
      ...env,
      TRUST_SERVICE_AUTH_TYPE: 'ClientAuth',
      TRUST_SERVICE_TOKEN_URL: 'https://platform.example.com/token',
      TRUST_SERVICE_CLIENT_ID: `client-${Math.random()}`,
      TRUST_SERVICE_CLIENT_SECRET: 'secret',
      TRUST_LIST_URL: 'https://trust.example.com/api/x509-certificates/validate',
      TRUST_SERVICE_DID_VERIFY_URL: 'https://trust.example.com/api/dids/verify',
    }
    post.mockReset()
    post.mockImplementation(async (url: string) => {
      if (url.endsWith('/token')) return { data: { data: { access_token: TOKEN } } }
      if (url.endsWith('/api/dids/verify')) return { data: { verified: true } }
      return { data: { matched: true } }
    })
  })

  afterAll(() => {
    process.env = env
  })

  it('posts the DID and tenant to the DID verify endpoint and reads `verified`', async () => {
    await expect(checkDidTrust(DID, false, TENANT_ID)).resolves.toBe(true)
    expect(post).toHaveBeenLastCalledWith(
      'https://trust.example.com/api/dids/verify',
      { did: DID, tenantId: TENANT_ID },
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Bearer ${TOKEN}` }),
        timeout: expect.any(Number),
      }),
    )
  })

  it('treats `verified: false` as untrusted', async () => {
    post.mockImplementation(async (url: string) =>
      url.endsWith('/token') ? { data: { data: { access_token: TOKEN } } } : { data: { verified: false } },
    )
    await expect(checkDidTrust(DID, true)).resolves.toBe(false)
  })

  it('sends no tenant for a dedicated agent', async () => {
    await checkDidTrust(DID, true, TENANT_ID)
    expect(post.mock.calls.at(-1)?.[1]).toEqual({ did: DID })
  })

  it('fails when TRUST_SERVICE_DID_VERIFY_URL is not configured', async () => {
    delete process.env.TRUST_SERVICE_DID_VERIFY_URL
    await expect(checkDidTrust(DID, true)).rejects.toThrow('TRUST_SERVICE_DID_VERIFY_URL is not configured')
  })

  it('keeps matching certificate chains at TRUST_LIST_URL with `matched`', async () => {
    await expect(checkX509Certificates(['MIIB'], false, TENANT_ID)).resolves.toBe(true)
    expect(post).toHaveBeenLastCalledWith(
      'https://trust.example.com/api/x509-certificates/validate',
      { x509: ['MIIB'], tenantId: TENANT_ID },
      expect.anything(),
    )
  })

  it('requires TRUST_SERVICE_DID_VERIFY_URL at startup when the DID trust list is enabled', () => {
    process.env.TRUST_LIST_DIDS_ENABLED = 'true'
    delete process.env.TRUST_SERVICE_DID_VERIFY_URL
    expect(() => validateAuthConfig()).toThrow('TRUST_SERVICE_DID_VERIFY_URL is required')

    process.env.TRUST_SERVICE_DID_VERIFY_URL = 'https://trust.example.com/api/dids/verify'
    expect(() => validateAuthConfig()).not.toThrow()
  })
})
