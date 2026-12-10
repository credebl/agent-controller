jest.mock('@credo-ts/core', () => ({
  asArray: (value: unknown) => (value === undefined ? [] : Array.isArray(value) ? value : [value]),
  ClaimFormat: { LdpVp: 'ldp_vp', JwtVp: 'jwt_vp' },
  DcqlService: class DcqlService {},
  GenericRecordsApi: class GenericRecordsApi {},
}))

jest.mock('@credo-ts/openid4vc', () => {
  class OpenId4VpVerifierService {}
  Object.assign(OpenId4VpVerifierService.prototype, {
    verifyPresentation: jest.fn(async () => ({ verified: true, presentation: 'credo' })),
    decodePresentation: jest.fn(),
  })
  return { OpenId4VpVerifierService }
})

jest.mock('../v2Presentation', () => ({
  getExpandedTypes: jest.fn(),
  isVcdm2Presentation: (presentation: { '@context'?: string[] }) =>
    presentation?.['@context']?.[0] === 'https://www.w3.org/ns/credentials/v2',
  signV2Presentation: jest.fn(),
  verifyV2Presentation: jest.fn(),
}))

import { OpenId4VpVerifierService } from '@credo-ts/openid4vc'

import { LdpVpV2, installOpenId4VpV2Ldp } from '../oid4vpV2'
import { verifyV2Presentation } from '../v2Presentation'

const verifyV2Mock = verifyV2Presentation as jest.Mock
const credential = {
  credentialSubject: { id: 'did:key:holder' },
  credentialStatus: { type: 'BitstringStatusListEntry' },
}
const vcdm2Presentation = {
  '@context': ['https://www.w3.org/ns/credentials/v2'],
  type: ['VerifiablePresentation'],
  verifiableCredential: [credential],
}
const verificationSession = { id: 'session-1' }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const agentContext = {} as any

installOpenId4VpV2Ldp()
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const verifyPresentation = (OpenId4VpVerifierService.prototype as any).verifyPresentation as (
  ...args: unknown[]
) => Promise<{ verified: boolean; reason?: string; presentation?: unknown }>

const verify = (hook?: jest.Mock, presentation: unknown = vcdm2Presentation, format = 'ldp_vp') =>
  verifyPresentation.call({ config: { verifyW3cCredentialStatus: hook } }, agentContext, {
    format,
    presentation,
    nonce: 'nonce',
    audience: 'aud',
    verificationSession,
  })

beforeEach(() => verifyV2Mock.mockReset())

describe('OID4VP verification of VCDM 2.0 ldp_vp', () => {
  it('runs the credential status hook after the signatures verify', async () => {
    verifyV2Mock.mockResolvedValue({ isValid: true })
    const hook = jest.fn().mockResolvedValue({ verified: true })

    const result = await verify(hook)

    expect(result.verified).toBe(true)
    expect(result.presentation).toBeInstanceOf(LdpVpV2)
    expect(hook).toHaveBeenCalledWith(agentContext, {
      presentation: result.presentation,
      format: 'ldp_vp',
      verificationSession,
    })
  })

  it('fails a presentation whose credential status check fails', async () => {
    verifyV2Mock.mockResolvedValue({ isValid: true })
    const hook = jest.fn().mockResolvedValue({ verified: false, reason: 'Credential status is revocation' })

    await expect(verify(hook)).resolves.toEqual({
      verified: false,
      reason: 'Credential status check failed. Credential status is revocation',
    })
  })

  it('does not check status when the signatures do not verify', async () => {
    verifyV2Mock.mockResolvedValue({ isValid: false, error: new Error('bad proof') })
    const hook = jest.fn()

    const result = await verify(hook)

    expect(result).toMatchObject({
      verified: false,
      reason: 'Error occurred during verification of presentation. bad proof',
    })
    expect(hook).not.toHaveBeenCalled()
  })

  it('verifies without a status check when no hook is configured', async () => {
    verifyV2Mock.mockResolvedValue({ isValid: true })
    await expect(verify(undefined)).resolves.toMatchObject({ verified: true })
  })

  it('leaves other presentations to Credo', async () => {
    const hook = jest.fn()
    await expect(verify(hook, 'header.payload.signature', 'jwt_vp')).resolves.toEqual({
      verified: true,
      presentation: 'credo',
    })
    expect(verifyV2Mock).not.toHaveBeenCalled()
  })
})
