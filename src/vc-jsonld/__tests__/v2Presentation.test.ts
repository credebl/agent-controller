import type { JsonObject } from '@credo-ts/core'

import { signV2Presentation, verifyV2Presentation } from '../v2Presentation'

const mockCreateProof = jest.fn(async (options: any) => ({
  proof: { type: 'DataIntegrityProof', cryptosuite: options.cryptosuite },
}))
const mockVerifySecured = jest.fn(async (): Promise<any> => ({ verified: true }))
const mockSignPresentation = jest.fn(async ({ presentation, suite }: any) => ({
  ...presentation,
  proof: { type: suite.type },
}))
const mockVcJsVerify = jest.fn(async (): Promise<any> => ({}))
const mockVerifyCredential = jest.fn(async (): Promise<any> => ({ isValid: true, validations: {} }))
const mockResolveSigningKey = jest.fn()

jest.mock('@credo-ts/core', () => ({
  Ed25519Signature2018: class {
    public type = 'Ed25519Signature2018'
  },
  Ed25519Signature2020: class {
    public type = 'Ed25519Signature2020'
  },
  W3cDataIntegrityApi: class W3cDataIntegrityApi {},
  asArray: (value: unknown) => (value === undefined ? [] : Array.isArray(value) ? value : [value]),
  parseDid: (did: string) => ({ did: did.split('#')[0] }),
  purposes: { AuthenticationProofPurpose: class {} },
  vcLibraries: {
    vc: {
      signPresentation: (options: unknown) => mockSignPresentation(options),
      verify: () => mockVcJsVerify(),
    },
  },
}))

jest.mock('../documentLoader', () => ({
  resolveDocumentLoader: jest.fn(),
  withInlineContexts: (loader: unknown) => loader,
}))
jest.mock('../kmsKeyPair', () => ({ createKmsKeyPairClass: () => class KeyPair {} }))
jest.mock('../signV2Credential', () => ({ resolveSigningKey: () => mockResolveSigningKey() }))
jest.mock('../verifyV2Credential', () => ({ verifyV2Credential: () => mockVerifyCredential() }))

const agentContext = {
  dependencyManager: {
    resolve: () => ({ createProofOrThrow: mockCreateProof, verifySecuredDocument: mockVerifySecured }),
  },
} as any

const holder = 'did:web:holder.example'
const verificationMethod = `${holder}#key-1`
const challenge = 'nonce'
const domain = 'verifier'
const credential: JsonObject = {
  type: ['VerifiableCredential'],
  credentialSubject: { id: holder },
  proof: { type: 'Ed25519Signature2018', verificationMethod: 'did:web:issuer.example#key-1' },
}

function sign(verificationMethodType: string, crv = 'Ed25519') {
  mockResolveSigningKey.mockResolvedValue({
    verificationMethodType,
    publicJwk: { toJson: () => ({ crv }), jwkTypeHumanDescription: `key ${crv}` },
  })
  return signV2Presentation(agentContext, { credentials: [credential], verificationMethod, challenge, domain })
}

function verify(proof: unknown, changes: JsonObject = {}) {
  const presentation = { holder, verifiableCredential: [credential], proof, ...changes } as JsonObject
  return verifyV2Presentation(agentContext, { presentation, challenge, domain })
}

beforeEach(() => jest.clearAllMocks())

describe('signV2Presentation', () => {
  it.each([
    ['Ed25519VerificationKey2018', 'Ed25519Signature2018'],
    ['Ed25519VerificationKey2020', 'Ed25519Signature2020'],
  ])('signs with the suite of a %s holder key', async (type, proofType) => {
    await expect(sign(type)).resolves.toMatchObject({ holder, proof: { type: proofType } })
    expect(mockCreateProof).not.toHaveBeenCalled()
  })

  it.each(['JsonWebKey2020', 'Multikey'])('signs with eddsa-jcs-2022 for a %s holder key', async (type) => {
    await expect(sign(type)).resolves.toMatchObject({
      holder,
      verifiableCredential: [credential],
      proof: { type: 'DataIntegrityProof', cryptosuite: 'eddsa-jcs-2022' },
    })
    expect(mockCreateProof).toHaveBeenCalledWith(
      expect.objectContaining({ verificationMethod, proofPurpose: 'authentication', challenge, domain }),
    )
    expect(mockSignPresentation).not.toHaveBeenCalled()
  })

  it.each(['JsonWebKey2020', 'Multikey'])('refuses a P-256 %s holder key', async (type) => {
    await expect(sign(type, 'P-256')).rejects.toThrow('can only be presented with an Ed25519 holder key')
    expect(mockCreateProof).not.toHaveBeenCalled()
  })
})

describe('verifyV2Presentation with a Data Integrity proof', () => {
  const proof = { type: 'DataIntegrityProof', verificationMethod }

  it('checks the presentation proof, challenge and domain with Credo, and each credential on its own', async () => {
    await expect(verify(proof)).resolves.toEqual({ isValid: true })
    expect(mockVerifySecured).toHaveBeenCalledWith(expect.objectContaining({ proof }), {
      expectedProofPurpose: 'authentication',
      challenge,
      domain,
    })
    expect(mockVerifyCredential).toHaveBeenCalledTimes(1)
    expect(mockVcJsVerify).not.toHaveBeenCalled()
  })

  it('rejects an invalid presentation proof, with the reason', async () => {
    mockVerifySecured.mockResolvedValueOnce({ verified: false, errors: [{ title: 'Wrong challenge' }] })
    const result = await verify(proof)
    expect(result.isValid).toBe(false)
    expect(result.error?.message).toBe('Presentation proof is invalid: Wrong challenge')
  })

  it('rejects an invalid credential', async () => {
    mockVerifyCredential.mockResolvedValueOnce({ isValid: false, error: new Error('bad credential'), validations: {} })
    await expect(verify(proof)).resolves.toMatchObject({ isValid: false, error: new Error('bad credential') })
  })

  it('rejects a presentation that is not signed by its holder', async () => {
    const result = await verify(proof, { holder: { id: 'did:web:other.example' } })
    expect(result.error?.message).toContain('not signed by its holder')
  })

  it('rejects a credential of another subject', async () => {
    const other = { ...credential, credentialSubject: { id: 'did:web:other.example' } }
    const result = await verify(proof, { verifiableCredential: [other] })
    expect(result.error?.message).toContain('does not authenticate the credentialSubject')
  })
})

describe('verifyV2Presentation with a legacy proof', () => {
  const valid = { type: 'Ed25519Signature2018', verificationMethod }
  const attacker = { type: 'Ed25519Signature2018', verificationMethod: 'did:web:attacker.example#key-1' }

  it('accepts a presentation signed by the subject', async () => {
    mockVcJsVerify.mockResolvedValueOnce({
      verified: true,
      presentationResult: { results: [{ verified: true, proof: valid }] },
    })
    await expect(verify(valid)).resolves.toEqual({ isValid: true })
    expect(mockVerifySecured).not.toHaveBeenCalled()
  })

  it('does not count the signer of an invalid proof next to a valid one', async () => {
    mockVcJsVerify.mockResolvedValueOnce({
      verified: true,
      presentationResult: {
        results: [
          { verified: true, proof: attacker },
          { verified: false, proof: valid },
        ],
      },
    })
    const result = await verify([attacker, valid])
    expect(result.error?.message).toContain('does not authenticate the credentialSubject')
  })
})
