import type { JsonObject } from '@credo-ts/core'

import { signV2Credential } from '../signV2Credential'
import { verifyV2Credential } from '../verifyV2Credential'

const mockIssue = jest.fn(async ({ credential, suite }: any) => ({ ...credential, proof: { type: suite.type } }))
const mockVcJsVerify = jest.fn(async () => ({ verified: true }))
const mockCredoSign = jest.fn(async (_agentContext: unknown, options: any) => ({
  securedCredential: { ...options.credential, proof: { type: 'DataIntegrityProof', cryptosuite: options.cryptosuite } },
}))
const mockCredoVerify = jest.fn(async () => ({ isValid: true, validations: {} }))

jest.mock('@credo-ts/core', () => ({
  ClaimFormat: { DiVc: 'di_vc' },
  DidsApi: class DidsApi {},
  Ed25519Signature2018: class {
    public type = 'Ed25519Signature2018'
  },
  Ed25519Signature2020: class {
    public type = 'Ed25519Signature2020'
  },
  JsonTransformer: { fromJSON: (json: object) => json },
  VerificationMethod: class VerificationMethod {},
  W3cV2Credential: class W3cV2Credential {},
  W3cV2CredentialService: class W3cV2CredentialService {},
  W3cV2DataIntegrityVerifiableCredential: { fromObject: (credential: object) => credential },
  asArray: (value: unknown) => (Array.isArray(value) ? value : [value]),
  getPublicJwkFromVerificationMethod: () => ({ legacyKeyId: 'key' }),
  parseDid: (did: string) => ({ did: did.split('#')[0], fragment: did.split('#')[1] }),
  vcLibraries: {
    vc: {
      issue: (options: unknown) => mockIssue(options),
      verifyCredential: () => mockVcJsVerify(),
    },
  },
}))

jest.mock('../documentLoader', () => ({
  resolveDocumentLoader: jest.fn(),
  withInlineContexts: (loader: unknown) => loader,
}))

jest.mock('../kmsKeyPair', () => ({ createKmsKeyPairClass: () => class KeyPair {} }))

const agentContext = {
  dependencyManager: {
    resolve: (token: { name: string }) =>
      token.name === 'DidsApi'
        ? { getCreatedDids: async () => [] }
        : { signCredential: mockCredoSign, verifyCredential: mockCredoVerify },
  },
} as any

const verificationMethod = 'did:web:issuer.example#key-1'
const credential: JsonObject = {
  '@context': ['https://www.w3.org/ns/credentials/v2'],
  type: ['VerifiableCredential', 'BitstringStatusListCredential'],
  issuer: 'did:web:issuer.example',
}

function sign(type: string, proofType?: 'Ed25519Signature2018' | 'Ed25519Signature2020') {
  return signV2Credential(agentContext, {
    credential,
    verificationMethod,
    proofType,
    documentLoader: (async () => ({ document: { type } })) as any,
  })
}

beforeEach(() => jest.clearAllMocks())

describe('signV2Credential', () => {
  it.each([
    ['Ed25519VerificationKey2018', 'Ed25519Signature2018'],
    ['Ed25519VerificationKey2020', 'Ed25519Signature2020'],
  ] as const)('signs with the suite of a %s verification method', async (type, proofType) => {
    await expect(sign(type)).resolves.toMatchObject({ proof: { type: proofType } })
    await expect(sign(type, proofType)).resolves.toMatchObject({ proof: { type: proofType } })
    expect(mockCredoSign).not.toHaveBeenCalled()
  })

  it.each(['JsonWebKey2020', 'Multikey'])('signs with eddsa-jcs-2022 for a %s verification method', async (type) => {
    await expect(sign(type)).resolves.toEqual({
      ...credential,
      proof: { type: 'DataIntegrityProof', cryptosuite: 'eddsa-jcs-2022' },
    })
    expect(mockIssue).not.toHaveBeenCalled()
  })

  it.each([
    ['Ed25519VerificationKey2018', 'Ed25519Signature2020'],
    ['Ed25519VerificationKey2020', 'Ed25519Signature2018'],
    ['JsonWebKey2020', 'Ed25519Signature2018'],
    ['JsonWebKey2020', 'Ed25519Signature2020'],
    ['Multikey', 'Ed25519Signature2018'],
    ['Multikey', 'Ed25519Signature2020'],
  ] as const)('refuses a %s verification method with %s', async (type, proofType) => {
    await expect(sign(type, proofType)).rejects.toThrow(
      `${proofType} can't be verified with the ${type} verification method ${verificationMethod}`,
    )
    expect(mockIssue).not.toHaveBeenCalled()
  })
})

describe('verifyV2Credential', () => {
  it('verifies a Data Integrity proof with Credo and a legacy proof with vc-js', async () => {
    const dataIntegrity = { ...credential, proof: { type: 'DataIntegrityProof', cryptosuite: 'eddsa-jcs-2022' } }
    await expect(verifyV2Credential(agentContext, { credential: dataIntegrity })).resolves.toMatchObject({
      isValid: true,
    })
    expect(mockCredoVerify).toHaveBeenCalledTimes(1)
    expect(mockVcJsVerify).not.toHaveBeenCalled()

    const legacy = { ...credential, proof: { type: 'Ed25519Signature2018', verificationMethod } }
    await expect(verifyV2Credential(agentContext, { credential: legacy })).resolves.toMatchObject({ isValid: true })
    expect(mockVcJsVerify).toHaveBeenCalledTimes(1)
  })

  it('reports an invalid Data Integrity proof', async () => {
    mockCredoVerify.mockResolvedValueOnce({
      isValid: false,
      validations: { dataModel: { isValid: true }, signature: { isValid: false, error: new Error('bad proof') } },
    })
    const result = await verifyV2Credential(agentContext, {
      credential: { ...credential, proof: { type: 'DataIntegrityProof', cryptosuite: 'eddsa-jcs-2022' } },
    })
    expect(result).toMatchObject({ isValid: false, error: new Error('bad proof') })
  })
})
