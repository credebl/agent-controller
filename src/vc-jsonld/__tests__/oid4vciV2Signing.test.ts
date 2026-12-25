import type { Mock } from 'bun:test'

import { ClaimFormat, JsonTransformer, W3cCredential, W3cV2Credential } from '@credo-ts/core'
import { OpenId4VcIssuerService } from '@credo-ts/openid4vc'

jest.mock('@credo-ts/core', () => {
  class W3cCredential {
    public constructor(json: object) {
      Object.assign(this, json)
    }
  }
  class W3cV2Credential extends W3cCredential {}
  return {
    ClaimFormat: { LdpVc: 'ldp_vc', JwtVc: 'jwt_vc' },
    W3cCredential,
    W3cV2Credential,
    JsonTransformer: {
      fromJSON: (json: object, Class: new (json: object) => object) => new Class(json),
      toJSON: (instance: object) => ({ ...instance }),
    },
  }
})

import { installOpenId4VciV2LdpSigning } from '../oid4vciV2Signing'
import { signV2Credential } from '../signV2Credential'

const originalSign = jest.fn(async () => ({ encoded: 'signed-by-credo' }))

jest.mock('@credo-ts/openid4vc', () => {
  class OpenId4VcIssuerService {}
  ;(OpenId4VcIssuerService.prototype as any).signW3cCredential = (...args: unknown[]) => originalSign(...args)
  return { OpenId4VcIssuerService }
})

jest.mock('../signV2Credential', () => ({
  signV2Credential: jest.fn(async () => ({ proof: { type: 'Ed25519Signature2018' } })),
}))

const signV2Mock = signV2Credential as Mock<any>
const agentContext = {} as any
const VM = 'did:key:z6Mk#z6Mk'

const v2Credential = JsonTransformer.fromJSON(
  {
    '@context': ['https://www.w3.org/ns/credentials/v2'],
    type: ['VerifiableCredential'],
    issuer: { id: 'did:key:z6Mk' },
    validFrom: '2026-12-01T00:00:00Z',
    credentialSubject: { id: 'did:key:holder', name: 'Alice' },
  },
  W3cV2Credential,
)

const v1Credential = JsonTransformer.fromJSON(
  {
    '@context': ['https://www.w3.org/2018/credentials/v1'],
    type: ['VerifiableCredential'],
    issuer: 'did:key:z6Mk',
    issuanceDate: '2026-12-01T00:00:00Z',
    credentialSubject: { id: 'did:key:holder', name: 'Alice' },
  },
  W3cCredential,
)

function sign(format: ClaimFormat, options: Record<string, unknown>) {
  const service = new (OpenId4VcIssuerService as any)()
  return service.signW3cCredential(agentContext, format, options)
}

beforeAll(() => installOpenId4VciV2LdpSigning())
beforeEach(() => jest.clearAllMocks())

describe('installOpenId4VciV2LdpSigning', () => {
  it.each(['Ed25519Signature2018', 'Ed25519Signature2020'])(
    'signs a VCDM 2.0 ldp_vc credential with %s through signV2Credential',
    async (proofType) => {
      const result = await sign(ClaimFormat.LdpVc, { credential: v2Credential, verificationMethod: VM, proofType })

      expect(signV2Mock).toHaveBeenCalledWith(agentContext, {
        credential: expect.objectContaining({ '@context': ['https://www.w3.org/ns/credentials/v2'] }),
        verificationMethod: VM,
        proofType,
      })
      expect(result).toEqual({ encoded: { proof: { type: 'Ed25519Signature2018' } } })
      expect(originalSign).not.toHaveBeenCalled()
    },
  )

  it('rejects a VCDM 2.0 ldp_vc credential without a legacy proofType', async () => {
    await expect(
      sign(ClaimFormat.LdpVc, { credential: v2Credential, verificationMethod: VM, proofType: 'eddsa-jcs-2022' }),
    ).rejects.toThrow('needs proofType Ed25519Signature2018 or Ed25519Signature2020')
    expect(signV2Mock).not.toHaveBeenCalled()
  })

  it('leaves VCDM 1.1 ldp_vc credentials to Credo', async () => {
    const options = { credential: v1Credential, verificationMethod: VM }
    await expect(sign(ClaimFormat.LdpVc, options)).resolves.toEqual({ encoded: 'signed-by-credo' })
    expect(originalSign).toHaveBeenCalledWith(agentContext, ClaimFormat.LdpVc, options)
    expect(signV2Mock).not.toHaveBeenCalled()
  })

  it('leaves JWT credentials to Credo', async () => {
    const options = { credential: v2Credential, verificationMethod: VM }
    await expect(sign(ClaimFormat.JwtVc, options)).resolves.toEqual({ encoded: 'signed-by-credo' })
    expect(signV2Mock).not.toHaveBeenCalled()
  })
})
