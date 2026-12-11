// Avoid loading Credo's ESM/native dependencies in Jest; only the symbols the hook touches are stubbed.
jest.mock('@credo-ts/core', () => ({ X509ModuleConfig: class X509ModuleConfig {} }))
jest.mock('../oid4vc-agent', () => ({
  getX509CertsByClientToken: jest.fn(),
  getX509CertsByUrl: jest.fn(),
}))

import { getX509CertsByClientToken, getX509CertsByUrl } from '../oid4vc-agent'
import { tenantIdFromContextCorrelationId } from '../tenantContext'
import { getTrustedCertificatesForVerification } from '../x509TrustedCertificates'

const TENANT_ID = '550e8400-e29b-41d4-a716-446655440000'
const ROOT_PEM = '-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----'
const LOCAL_PEM = '-----BEGIN CERTIFICATE-----\nLOCAL\n-----END CERTIFICATE-----'
const certificateChain = [{ leaf: true }] as never

const mockClientToken = getX509CertsByClientToken as jest.Mock
const mockByUrl = getX509CertsByUrl as jest.Mock

function agentContext(contextCorrelationId: string, localCertificates: string[] = []) {
  return {
    contextCorrelationId,
    config: { logger: { warn: jest.fn() } },
    dependencyManager: { resolve: () => ({ trustedCertificates: localCertificates }) },
  } as never
}

describe('tenantIdFromContextCorrelationId', () => {
  it('returns the tenant id of a tenant context', () => {
    expect(tenantIdFromContextCorrelationId(`tenant-${TENANT_ID}`)).toBe(TENANT_ID)
  })

  it.each(['default', '', undefined, 'tenant-'])('returns undefined for %p', (contextCorrelationId) => {
    expect(tenantIdFromContextCorrelationId(contextCorrelationId)).toBeUndefined()
  })
})

describe('X.509 getTrustedCertificatesForVerification', () => {
  const env = process.env

  beforeEach(() => {
    process.env = { ...env }
    mockClientToken.mockReset().mockResolvedValue([ROOT_PEM])
    mockByUrl.mockReset()
  })

  afterAll(() => {
    process.env = env
  })

  describe('ClientAuth', () => {
    beforeEach(() => {
      process.env.TRUST_SERVICE_AUTH_TYPE = 'ClientAuth'
    })

    it('asks the trust service with the tenant id, not the tenant- context id', async () => {
      await expect(
        getTrustedCertificatesForVerification(agentContext(`tenant-${TENANT_ID}`), { certificateChain }),
      ).resolves.toEqual([ROOT_PEM])
      expect(mockClientToken).toHaveBeenCalledWith(TENANT_ID, certificateChain)
    })

    it('sends no tenant id for the root agent context', async () => {
      await getTrustedCertificatesForVerification(agentContext('default'), { certificateChain })
      expect(mockClientToken).toHaveBeenCalledWith(undefined, certificateChain)
    })
  })

  describe('NoAuth', () => {
    beforeEach(() => {
      process.env.TRUST_SERVICE_AUTH_TYPE = 'NoAuth'
      delete process.env.ALLOW_TRUST_LIST_FALLBACK
    })

    it('returns the certificates of the trust list', async () => {
      mockByUrl.mockResolvedValue([ROOT_PEM])
      await expect(
        getTrustedCertificatesForVerification(agentContext(`tenant-${TENANT_ID}`), { certificateChain }),
      ).resolves.toEqual([ROOT_PEM])
      expect(mockClientToken).not.toHaveBeenCalled()
    })

    it('falls back to locally trusted certificates outside production', async () => {
      process.env.NODE_ENV = 'DEV'
      mockByUrl.mockRejectedValue(new Error('unreachable'))
      await expect(
        getTrustedCertificatesForVerification(agentContext('default', [LOCAL_PEM]), { certificateChain }),
      ).resolves.toEqual([LOCAL_PEM])
    })

    it('does not fall back in production unless ALLOW_TRUST_LIST_FALLBACK=true', async () => {
      process.env.NODE_ENV = 'PROD'
      mockByUrl.mockRejectedValue(new Error('unreachable'))
      await expect(
        getTrustedCertificatesForVerification(agentContext('default', [LOCAL_PEM]), { certificateChain }),
      ).rejects.toThrow('unreachable')

      process.env.ALLOW_TRUST_LIST_FALLBACK = 'true'
      await expect(
        getTrustedCertificatesForVerification(agentContext('default', [LOCAL_PEM]), { certificateChain }),
      ).resolves.toEqual([LOCAL_PEM])
    })

    it('rethrows when there are no locally trusted certificates to fall back to', async () => {
      process.env.NODE_ENV = 'DEV'
      mockByUrl.mockRejectedValue(new Error('unreachable'))
      await expect(
        getTrustedCertificatesForVerification(agentContext('default'), { certificateChain }),
      ).rejects.toThrow('unreachable')
    })
  })
})
