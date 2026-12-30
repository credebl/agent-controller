jest.mock('@credo-ts/core', () => {
  class W3cV2CredentialService {}
  Object.assign(W3cV2CredentialService.prototype, {
    verifyPresentation: jest.fn(async () => ({ isValid: true, from: 'credo' })),
  })
  return {
    asArray: (value: unknown) => (value === undefined ? [] : Array.isArray(value) ? value : [value]),
    ClaimFormat: { LdpVp: 'ldp_vp', JwtVp: 'jwt_vp' },
    DcqlService: class DcqlService {},
    GenericRecordsApi: class GenericRecordsApi {},
    W3cV2CredentialService,
  }
})

jest.mock('@credo-ts/openid4vc', () => {
  class OpenId4VpVerifierService {}
  Object.assign(OpenId4VpVerifierService.prototype, {
    verifyPresentation: jest.fn(),
    decodePresentation: jest.fn(() => 'credo-decoded'),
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

import type { Mock } from 'bun:test'

import { W3cV2CredentialService } from '@credo-ts/core'
import { OpenId4VpVerifierService } from '@credo-ts/openid4vc'

import { LdpVpV2, installOpenId4VpV2Ldp } from '../oid4vpV2'
import { verifyV2Presentation } from '../v2Presentation'

type AnyFn = (...args: unknown[]) => unknown

const verifyV2Mock = verifyV2Presentation as Mock<any>
const verifierPrototype = OpenId4VpVerifierService.prototype as unknown as Record<string, AnyFn>
const v2ServicePrototype = W3cV2CredentialService.prototype as unknown as Record<string, AnyFn>
const credoVerifyPresentation = verifierPrototype.verifyPresentation
const credoV2VerifyPresentation = v2ServicePrototype.verifyPresentation

const vcdm2Presentation = {
  '@context': ['https://www.w3.org/ns/credentials/v2'],
  type: ['VerifiablePresentation'],
  verifiableCredential: [{ credentialSubject: { id: 'did:key:holder' } }],
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const agentContext = {} as any

installOpenId4VpV2Ldp()

beforeEach(() => verifyV2Mock.mockReset())

describe('installOpenId4VpV2Ldp verifier side', () => {
  it("leaves Credo's OID4VP verifyPresentation in place, so Credo runs the status hook", () => {
    expect(verifierPrototype.verifyPresentation).toBe(credoVerifyPresentation)
  })

  it('decodes a VCDM 2.0 ldp_vp as LdpVpV2 and leaves other presentations to Credo', () => {
    expect(
      verifierPrototype.decodePresentation(agentContext, { format: 'ldp_vp', presentation: vcdm2Presentation }),
    ).toBeInstanceOf(LdpVpV2)
    expect(
      verifierPrototype.decodePresentation(agentContext, {
        format: 'ldp_vp',
        presentation: { '@context': ['https://www.w3.org/2018/credentials/v1'] },
      }),
    ).toBe('credo-decoded')
  })

  it('takes a Data Integrity presentation only when one of its credentials has a legacy proof', () => {
    const decode = (credentialProof: string) =>
      verifierPrototype.decodePresentation(agentContext, {
        format: 'ldp_vp',
        presentation: {
          ...vcdm2Presentation,
          proof: { type: 'DataIntegrityProof' },
          verifiableCredential: [{ proof: { type: credentialProof } }],
        },
      })
    expect(decode('Ed25519Signature2018')).toBeInstanceOf(LdpVpV2)
    expect(decode('Ed25519Signature2020')).toBeInstanceOf(LdpVpV2)
    expect(decode('DataIntegrityProof')).toBe('credo-decoded')
  })

  it('verifies the proofs of an LdpVpV2 with the VCDM 2.0 JSON-LD verifier', async () => {
    const outcome = { isValid: false, error: new Error('bad proof') }
    verifyV2Mock.mockResolvedValue(outcome)

    const result = await v2ServicePrototype.verifyPresentation(agentContext, {
      presentation: new LdpVpV2(vcdm2Presentation),
      challenge: 'nonce',
      domain: 'aud',
      trustedIssuers: jest.fn(),
    })

    expect(verifyV2Mock).toHaveBeenCalledWith(agentContext, {
      presentation: vcdm2Presentation,
      challenge: 'nonce',
      domain: 'aud',
    })
    expect(result).toBe(outcome)
  })

  it("leaves other presentations to Credo's W3cV2CredentialService", async () => {
    const options = { presentation: { '@context': ['https://www.w3.org/ns/credentials/v2'], proof: {} } }

    await expect(v2ServicePrototype.verifyPresentation(agentContext, options)).resolves.toEqual({
      isValid: true,
      from: 'credo',
    })
    expect(credoV2VerifyPresentation).toHaveBeenCalledWith(agentContext, options)
    expect(verifyV2Mock).not.toHaveBeenCalled()
  })
})
