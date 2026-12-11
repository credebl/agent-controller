// Avoid loading Credo's ESM/native dependencies in Jest; only the symbols the trust list touches are stubbed.
jest.mock('@credo-ts/core', () => ({
  LogLevel: { info: 2 },
  parseDid: (didUrl: string) => {
    if (!/^did:[a-z0-9]+:.+/.test(didUrl)) throw new Error(`Error parsing did '${didUrl}'`)
    return { did: didUrl.split('#')[0], didUrl }
  },
}))
jest.mock('../logger', () => ({
  TsLogger: class {
    public info = jest.fn()
    public warn = jest.fn()
  },
}))
jest.mock('../helpers', () => ({ checkDidTrust: jest.fn() }))

import { checkDidTrust } from '../helpers'
import { recordedIssuerTrust, runInHolderReceiptContext } from '../holderReceiptContext'
import { createDidTrustListHook, parseTrustList } from '../trustList'

const ISSUER = 'did:web:issuer.example.com'
const OTHER = 'did:key:z6MkOther'
const TENANT_ID = '550e8400-e29b-41d4-a716-446655440000'
const CERT = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'

const mockCheckDidTrust = checkDidTrust as jest.Mock
const fetchMock = jest.fn()

function agentContext(contextCorrelationId = 'default') {
  return {
    contextCorrelationId,
    config: { logger: { warn: jest.fn(), error: jest.fn() } },
  } as never
}

function respondWith(body: unknown, status = 200) {
  fetchMock.mockResolvedValue({ ok: status < 400, status, json: async () => body })
}

const credential = { type: 'credential', credential: {} }
const didSigner = (didUrl = `${ISSUER}#key-1`) => ({ method: 'did' as const, didUrl })

describe('parseTrustList', () => {
  it('reads the original array of certificates, without DIDs', () => {
    expect(parseTrustList([CERT])).toEqual({ certificates: [CERT] })
  })

  it('reads certificates and DIDs from the object form, reducing DID URLs to DIDs', () => {
    expect(parseTrustList({ certificates: [CERT], dids: [ISSUER, `${OTHER}#key-1`] })).toEqual({
      certificates: [CERT],
      dids: [ISSUER, OTHER],
    })
  })

  it('keeps an empty DID list, which trusts no DID', () => {
    expect(parseTrustList({ dids: [] })).toEqual({ certificates: [], dids: [] })
  })

  it('drops entries that are not DIDs', () => {
    expect(parseTrustList({ dids: [ISSUER, 'not-a-did', 42] }).dids).toEqual([ISSUER])
  })

  it('rejects malformed trust lists', () => {
    expect(() => parseTrustList('nope')).toThrow('must be an array of certificates or an object')
    expect(() => parseTrustList({ dids: ISSUER })).toThrow('"dids" must be an array')
    expect(() => parseTrustList({ certificates: CERT })).toThrow('"certificates" must be an array')
  })
})

describe('DID trust list hook', () => {
  const env = process.env

  beforeEach(() => {
    process.env = {
      ...env,
      TRUST_LIST_URL: 'https://trust.example.com/list.json',
      TRUST_LIST_DIDS_ENABLED: 'true',
      TRUST_SERVICE_AUTH_TYPE: 'NoAuth',
      NODE_ENV: 'PROD',
    }
    delete process.env.ALLOW_TRUST_LIST_FALLBACK
    fetchMock.mockReset()
    mockCheckDidTrust.mockReset()
    global.fetch = fetchMock as never
  })

  afterAll(() => {
    process.env = env
  })

  const hook = createDidTrustListHook({ isDedicated: true })

  it('does nothing unless TRUST_LIST_DIDS_ENABLED=true', async () => {
    delete process.env.TRUST_LIST_DIDS_ENABLED
    await expect(hook(agentContext(), { signer: didSigner(), verification: credential })).resolves.toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('leaves X.509 signers to the X.509 hook', async () => {
    const signer = { method: 'x509' as const, certificateChain: [] }
    await expect(hook(agentContext(), { signer, verification: credential })).resolves.toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['oauth2SecuredAuthorizationRequest', 'openId4VciCredentialIssuerMetadata', 'mdocReaderAuth'])(
    'does not apply the issuer trust list to %s',
    async (type) => {
      await expect(hook(agentContext(), { signer: didSigner(), verification: { type } })).resolves.toBeUndefined()
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it.each(['credential', 'openId4VpCredential'])('returns the trusted DIDs for a %s', async (type) => {
    respondWith({ certificates: [CERT], dids: [ISSUER, OTHER] })
    await expect(hook(agentContext(), { signer: didSigner(), verification: { type } })).resolves.toEqual({
      trustedIssuers: [
        { method: 'did', issuance: ISSUER },
        { method: 'did', issuance: OTHER },
      ],
    })
  })

  it('trusts nothing when the trust list has an empty DID list', async () => {
    respondWith({ certificates: [CERT], dids: [] })
    await expect(hook(agentContext(), { signer: didSigner(), verification: credential })).resolves.toEqual({
      trustedIssuers: [],
    })
  })

  it('trusts nothing when the trust list has no DIDs member', async () => {
    respondWith([CERT])
    const context = agentContext()
    await expect(hook(context, { signer: didSigner(), verification: credential })).resolves.toEqual({
      trustedIssuers: [],
    })
  })

  it('trusts nothing when the trust list cannot be fetched', async () => {
    respondWith({}, 503)
    await expect(hook(agentContext(), { signer: didSigner(), verification: credential })).resolves.toEqual({
      trustedIssuers: [],
    })
  })

  it('still trusts nothing in production with ALLOW_TRUST_LIST_FALLBACK=true', async () => {
    process.env.ALLOW_TRUST_LIST_FALLBACK = 'true'
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))
    await expect(hook(agentContext(), { signer: didSigner(), verification: credential })).resolves.toEqual({
      trustedIssuers: [],
    })
  })

  it('skips the check outside production with ALLOW_TRUST_LIST_FALLBACK=true', async () => {
    process.env.ALLOW_TRUST_LIST_FALLBACK = 'true'
    process.env.NODE_ENV = 'DEV'
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))
    const context = agentContext()
    await expect(hook(context, { signer: didSigner(), verification: credential })).resolves.toBeUndefined()
  })

  describe('holder receipt', () => {
    const receipt = <T>(callback: () => Promise<T>) => runInHolderReceiptContext(callback)

    it('records an untrusted issuer and stores the credential instead of rejecting it', async () => {
      respondWith({ certificates: [CERT], dids: [OTHER] })
      const decision = await receipt(async () => {
        await expect(hook(agentContext(), { signer: didSigner(), verification: credential })).resolves.toBeUndefined()
        return recordedIssuerTrust(ISSUER)
      })
      expect(decision).toBe('untrusted')
    })

    it('records a trusted issuer', async () => {
      respondWith({ certificates: [CERT], dids: [ISSUER] })
      const decision = await receipt(async () => {
        await expect(hook(agentContext(), { signer: didSigner(), verification: credential })).resolves.toBeUndefined()
        return recordedIssuerTrust(ISSUER)
      })
      expect(decision).toBe('trusted')
    })

    it('records an unknown issuer when the trust list cannot be read', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))
      const decision = await receipt(async () => {
        await expect(hook(agentContext(), { signer: didSigner(), verification: credential })).resolves.toBeUndefined()
        return recordedIssuerTrust(ISSUER)
      })
      expect(decision).toBe('unknown')
    })

    it('still rejects at receipt with TRUST_LIST_HOLDER_POLICY=reject', async () => {
      process.env.TRUST_LIST_HOLDER_POLICY = 'reject'
      respondWith({ certificates: [CERT], dids: [OTHER] })
      const decision = await receipt(async () => {
        await expect(hook(agentContext(), { signer: didSigner(), verification: credential })).resolves.toEqual({
          trustedIssuers: [{ method: 'did', issuance: OTHER }],
        })
        return recordedIssuerTrust(ISSUER)
      })
      expect(decision).toBeUndefined()
    })
  })

  describe('ClientAuth', () => {
    beforeEach(() => {
      process.env.TRUST_SERVICE_AUTH_TYPE = 'ClientAuth'
    })

    it('asks the trust service about the signer DID, scoped to the tenant id without the tenant- prefix', async () => {
      mockCheckDidTrust.mockResolvedValue(true)
      const sharedHook = createDidTrustListHook({ isDedicated: false })
      await expect(
        sharedHook(agentContext(`tenant-${TENANT_ID}`), { signer: didSigner(), verification: credential }),
      ).resolves.toEqual({ trustedIssuers: [{ method: 'did', issuance: ISSUER }] })
      expect(mockCheckDidTrust).toHaveBeenCalledWith(ISSUER, false, TENANT_ID)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('trusts nothing when the trust service does not match the DID', async () => {
      mockCheckDidTrust.mockResolvedValue(false)
      await expect(hook(agentContext(), { signer: didSigner(), verification: credential })).resolves.toEqual({
        trustedIssuers: [],
      })
    })

    it('trusts nothing when the trust service fails', async () => {
      mockCheckDidTrust.mockRejectedValue(new Error('trust-service match request failed with status 500'))
      await expect(hook(agentContext(), { signer: didSigner(), verification: credential })).resolves.toEqual({
        trustedIssuers: [],
      })
    })
  })
})
