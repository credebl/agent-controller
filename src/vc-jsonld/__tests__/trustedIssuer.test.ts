jest.mock('@credo-ts/core', () => ({
  TrustedIssuerContext: { ensureTrustedSigner: jest.fn() },
  asArray: (value: unknown) => (Array.isArray(value) ? value : [value]),
}))

import { TrustedIssuerContext } from '@credo-ts/core'

import { checkV2CredentialIssuerTrust } from '../trustedIssuer'

const ensureTrustedSigner = TrustedIssuerContext.ensureTrustedSigner as jest.Mock
const agentContext = {} as never
const DID_URL = 'did:web:issuer.example.com#key-1'

const credential = (verificationMethod: unknown) =>
  ({ proof: { type: 'Ed25519Signature2018', verificationMethod } }) as never

describe('VCDM 2.0 issuer trust', () => {
  beforeEach(() => ensureTrustedSigner.mockReset())

  it('accepts the string form of verificationMethod', async () => {
    ensureTrustedSigner.mockResolvedValue(undefined)

    await expect(checkV2CredentialIssuerTrust(agentContext, credential(DID_URL))).resolves.toBeUndefined()
    expect(ensureTrustedSigner).toHaveBeenCalledWith(
      agentContext,
      expect.objectContaining({
        signer: { method: 'did', didUrl: DID_URL },
      }),
    )
  })

  it('accepts the object form of verificationMethod that Credo signature suites support', async () => {
    ensureTrustedSigner.mockResolvedValue(undefined)

    await expect(checkV2CredentialIssuerTrust(agentContext, credential({ id: DID_URL }))).resolves.toBeUndefined()
    expect(ensureTrustedSigner).toHaveBeenCalledWith(
      agentContext,
      expect.objectContaining({
        signer: { method: 'did', didUrl: DID_URL },
      }),
    )
  })

  it('returns an error for a missing or malformed verificationMethod', async () => {
    await expect(checkV2CredentialIssuerTrust(agentContext, credential(undefined))).resolves.toBeInstanceOf(Error)
    await expect(checkV2CredentialIssuerTrust(agentContext, credential({}))).resolves.toBeInstanceOf(Error)
    expect(ensureTrustedSigner).not.toHaveBeenCalled()
  })
})
