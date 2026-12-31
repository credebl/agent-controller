import type { Mock } from 'bun:test'

import { JsonTransformer, Jwt, W3cJsonLdVerifiableCredential } from '@credo-ts/core'

import { AgentController } from '../src/controllers/agent/AgentController'
import { verifyBitstringStatus } from '../src/utils/bitstringStatusVerifier'
import { CREDENTIALS_V2_CONTEXT_URL } from '../src/vc-jsonld/constants'
import { verifyV2Credential } from '../src/vc-jsonld/verifyV2Credential'

jest.mock('@credo-ts/core', () => ({
  asArray: (value: unknown) => (value === undefined ? [] : Array.isArray(value) ? value : [value]),
  W3cV2DataIntegrityVerifiableCredential: {
    fromObject: jest.fn((securedCredential: unknown) => ({ securedCredential })),
  },
  JsonTransformer: { fromJSON: jest.fn((value: unknown) => value) },
  W3cJsonLdVerifiableCredential: class W3cJsonLdVerifiableCredential {},
  TypedArrayEncoder: { toBase58: jest.fn() },
  ClaimFormat: {},
  W3cCredentialRecord: class W3cCredentialRecord {},
  DidDocument: class DidDocument {},
  Jwt: { fromSerializedJwt: jest.fn() },
  verkeyToPublicJwk: jest.fn(),
  getKmsKeyIdForVerifiacationMethod: jest.fn(),
  getPublicJwkFromVerificationMethod: jest.fn(() => ({ publicKey: { kty: 'OKP' } })),
}))

jest.mock('../src/utils/constant', () => ({ ALGORITHM_MAP: {}, STATUS_LISTS_PATH: 'status-lists' }))

jest.mock('../src/errorHandlingService', () => ({
  __esModule: true,
  default: { handle: jest.fn((error: unknown) => error) },
}))

jest.mock('../src/utils/bitstringStatusVerifier', () => ({
  verifyBitstringStatus: jest.fn(),
}))

jest.mock('../src/vc-jsonld/verifyV2Credential', () => ({
  verifyV2Credential: jest.fn(),
}))

const V1_CREDENTIAL = {
  '@context': ['https://www.w3.org/2018/credentials/v1'],
  type: ['VerifiableCredential'],
  issuer: 'did:web:issuer.example',
  credentialSubject: { id: 'did:web:holder.example' },
}
const V2_CREDENTIAL = { ...V1_CREDENTIAL, '@context': [CREDENTIALS_V2_CONTEXT_URL] }
const V2_DATA_INTEGRITY_CREDENTIAL = {
  ...V2_CREDENTIAL,
  credentialStatus: {
    type: 'BitstringStatusListEntry',
    statusPurpose: 'revocation',
    statusListIndex: '1',
    statusListCredential: 'https://status.example.com/status-lists/1',
  },
  proof: { type: 'DataIntegrityProof', cryptosuite: 'eddsa-jcs-2022', proofValue: 'z123' },
}
const BITSTRING_CREDENTIAL = {
  ...V1_CREDENTIAL,
  credentialStatus: {
    type: 'BitstringStatusListEntry',
    statusPurpose: 'revocation',
    statusListIndex: '1',
    statusListCredential: 'https://status.example.com/status-lists/1',
  },
}
const STATUS_OK = {
  checked: true,
  revoked: false,
  verified: true,
  statusListUri: 'https://status.example.com/status-lists/1',
  statusListIndex: 1,
  statusPurpose: 'revocation',
}

const verifyBitstringMock = verifyBitstringStatus as Mock<any>
const verifyV2Mock = verifyV2Credential as Mock<any>
const fromSerializedJwtMock = Jwt.fromSerializedJwt as Mock<any>

function makeRequest() {
  return {
    agent: {
      context: { contextCorrelationId: 'test', config: { validitySkewSeconds: 30 } },
      config: { logger: { info: jest.fn() } },
      w3cCredentials: { verifyCredential: jest.fn(async () => ({ isValid: true, verifier: 'v1' })) },
      w3cV2Credentials: { verifyCredential: jest.fn(async () => ({ isValid: true, verifier: 'v2' })) },
      sdJwtVc: {
        verify: jest.fn(async () => ({ isValid: true, sdJwtVc: { header: {}, prettyClaims: { vct: 'x' } } })),
      },
    },
  } as any
}

beforeEach(() => {
  jest.clearAllMocks()
  verifyBitstringMock.mockResolvedValue(STATUS_OK)
  verifyV2Mock.mockResolvedValue({ isValid: true, verifier: 'v2-direct' })
})

describe('AgentController.verifyCredential', () => {
  const controller = new AgentController()

  it('verifies a VCDM 1.1 JSON credential with the Credo v1 API', async () => {
    const request = makeRequest()

    const result = await controller.verifyCredential(request, {
      credential: V1_CREDENTIAL,
      trustedIssuers: [{ method: 'did', issuance: 'did:web:issuer.example' }],
    })

    expect(JsonTransformer.fromJSON).toHaveBeenCalledWith(V1_CREDENTIAL, W3cJsonLdVerifiableCredential)
    expect(request.agent.w3cCredentials.verifyCredential).toHaveBeenCalledWith({
      credential: V1_CREDENTIAL,
      trustedIssuers: [{ method: 'did', issuance: 'did:web:issuer.example' }],
    })
    expect(request.agent.w3cV2Credentials.verifyCredential).not.toHaveBeenCalled()
    expect(verifyBitstringMock).toHaveBeenCalledWith(request.agent.context, V1_CREDENTIAL)
    expect(result).toEqual({ isValid: true, verified: true, verifier: 'v1', revocation: STATUS_OK })
  })

  it('disables Credo status verification for bitstring entries before checking them explicitly', async () => {
    const request = makeRequest()

    await controller.verifyCredential(request, { credential: BITSTRING_CREDENTIAL })

    expect(request.agent.w3cCredentials.verifyCredential).toHaveBeenCalledWith({
      credential: BITSTRING_CREDENTIAL,
      verifyCredentialStatus: false,
    })
    expect(verifyBitstringMock).toHaveBeenCalledWith(request.agent.context, BITSTRING_CREDENTIAL)
  })

  it('disables Credo status verification for array-valued bitstring entries', async () => {
    const request = makeRequest()
    const credential = {
      ...V1_CREDENTIAL,
      credentialStatus: [{ type: 'Other' }, BITSTRING_CREDENTIAL.credentialStatus],
    }

    await controller.verifyCredential(request, { credential })

    expect(request.agent.w3cCredentials.verifyCredential).toHaveBeenCalledWith({
      credential,
      verifyCredentialStatus: false,
    })
  })

  it('leaves Credo status verification enabled for other status mechanisms', async () => {
    const request = makeRequest()
    const credential = {
      ...V1_CREDENTIAL,
      credentialStatus: { type: 'StatusList2021Entry' },
    }

    await controller.verifyCredential(request, { credential })

    expect(request.agent.w3cCredentials.verifyCredential).toHaveBeenCalledWith({ credential })
  })

  it('verifies a VCDM 2.0 JSON credential with the V2 helper', async () => {
    const request = makeRequest()

    const result = await controller.verifyCredential(request, { credential: V2_CREDENTIAL })

    expect(verifyV2Mock).toHaveBeenCalledWith(request.agent.context, { credential: V2_CREDENTIAL })
    expect(request.agent.w3cCredentials.verifyCredential).not.toHaveBeenCalled()
    expect(result).toEqual({ isValid: true, verified: true, verifier: 'v2-direct', revocation: STATUS_OK })
  })

  it('verifies a VCDM 2.0 DataIntegrityProof credential with the Credo v2 API and checks its status', async () => {
    const request = makeRequest()

    const result = await controller.verifyCredential(request, { credential: V2_DATA_INTEGRITY_CREDENTIAL })

    expect(request.agent.w3cV2Credentials.verifyCredential).toHaveBeenCalledWith({
      credential: { securedCredential: V2_DATA_INTEGRITY_CREDENTIAL },
      verifyCredentialStatus: false,
    })
    expect(verifyV2Mock).not.toHaveBeenCalled()
    expect(verifyBitstringMock).toHaveBeenCalledWith(request.agent.context, V2_DATA_INTEGRITY_CREDENTIAL)
    expect(result).toEqual({ isValid: true, verified: true, verifier: 'v2', revocation: STATUS_OK })
  })

  it('marks a revoked VCDM 2.0 DataIntegrityProof credential as invalid', async () => {
    const request = makeRequest()
    verifyBitstringMock.mockResolvedValue({ ...STATUS_OK, revoked: true })

    const result = await controller.verifyCredential(request, { credential: V2_DATA_INTEGRITY_CREDENTIAL })

    expect(result).toMatchObject({ isValid: false, verified: false, revocation: { revoked: true } })
  })

  it('keeps VCDM 2.0 credentials with a legacy Ed25519 proof on the V2 helper', async () => {
    const request = makeRequest()
    const credential = { ...V2_CREDENTIAL, proof: { type: 'Ed25519Signature2018', jws: 'a..b' } }

    await controller.verifyCredential(request, { credential })

    expect(verifyV2Mock).toHaveBeenCalledWith(request.agent.context, { credential })
    expect(request.agent.w3cV2Credentials.verifyCredential).not.toHaveBeenCalled()
  })

  it('detects a VCDM 2.0 compact JWT from its payload context', async () => {
    fromSerializedJwtMock.mockReturnValue({
      payload: { additionalClaims: { vc: { '@context': [CREDENTIALS_V2_CONTEXT_URL] } } },
    })
    const request = makeRequest()

    await controller.verifyCredential(request, { credential: 'header.payload.signature' })

    expect(fromSerializedJwtMock).toHaveBeenCalledWith('header.payload.signature')
    expect(request.agent.w3cV2Credentials.verifyCredential).toHaveBeenCalledWith({
      credential: 'header.payload.signature',
    })
  })

  it('falls back to the v1 API when a compact JWT cannot be parsed', async () => {
    fromSerializedJwtMock.mockImplementation(() => {
      throw new Error('not a JWT')
    })
    const request = makeRequest()

    await controller.verifyCredential(request, { credential: 'opaque-credential' })

    expect(request.agent.w3cCredentials.verifyCredential).toHaveBeenCalledWith({ credential: 'opaque-credential' })
  })

  it('marks a cryptographically valid but revoked credential as invalid', async () => {
    const revokedStatus = { ...STATUS_OK, revoked: true }
    verifyBitstringMock.mockResolvedValue(revokedStatus)
    const request = makeRequest()

    const result = await controller.verifyCredential(request, { credential: V1_CREDENTIAL })

    expect(result).toEqual({ isValid: false, verified: false, verifier: 'v1', revocation: revokedStatus })
  })

  it('marks a credential invalid when revocation verification fails', async () => {
    const failedStatus = { ...STATUS_OK, verified: false, error: 'status list proof failed' }
    verifyBitstringMock.mockResolvedValue(failedStatus)
    const request = makeRequest()

    const result = await controller.verifyCredential(request, { credential: V1_CREDENTIAL })

    expect(result.isValid).toBe(false)
    expect(result.verified).toBe(false)
    expect(result.revocation).toEqual(failedStatus)
  })
})

describe('AgentController.verifyCredential: status, validity period and trustedIssuers', () => {
  const controller = new AgentController()
  const { credentialStatus: _status, ...dataIntegrity } = V2_DATA_INTEGRITY_CREDENTIAL
  const unsupported = { credentialStatus: { type: 'StatusList2021Entry' } }
  const NOT_CHECKED = { checked: false, revoked: false, verified: true }
  const offset = (ms: number) => new Date(Date.now() + ms).toISOString()

  it.each([
    ['VCDM 1.1', V1_CREDENTIAL],
    ['VCDM 2.0', V2_CREDENTIAL],
    ['VCDM 2.0 DataIntegrityProof', dataIntegrity],
  ])('marks a %s credential with an unsupported credentialStatus type as invalid', async (_name, credential) => {
    verifyBitstringMock.mockResolvedValue(NOT_CHECKED)

    const result = await controller.verifyCredential(makeRequest(), { credential: { ...credential, ...unsupported } })

    expect(result).toMatchObject({
      isValid: false,
      verified: false,
      revocation: { checked: false, verified: false, error: expect.stringContaining('not supported') },
    })
  })

  it('marks a JWT credential with an unsupported credentialStatus type as invalid', async () => {
    verifyBitstringMock.mockResolvedValue(NOT_CHECKED)
    fromSerializedJwtMock.mockReturnValue({ payload: { additionalClaims: { ...V2_CREDENTIAL, ...unsupported } } })

    const result = await controller.verifyCredential(makeRequest(), { credential: 'header.payload.signature' })

    expect(result).toMatchObject({ isValid: false, revocation: { verified: false } })
  })

  it('does not let a checked status entry hide one of an unsupported type', async () => {
    const credentialStatus = [V2_DATA_INTEGRITY_CREDENTIAL.credentialStatus, unsupported.credentialStatus]

    const result = await controller.verifyCredential(makeRequest(), {
      credential: { ...dataIntegrity, credentialStatus },
    })

    expect(result).toMatchObject({ isValid: false, revocation: { verified: false } })
  })

  it('accepts an unsupported credentialStatus type when the caller turns the status check off', async () => {
    verifyBitstringMock.mockResolvedValue(NOT_CHECKED)

    const result = await controller.verifyCredential(makeRequest(), {
      credential: { ...dataIntegrity, ...unsupported },
      verifyCredentialStatus: false,
    })

    expect(result).toMatchObject({ isValid: true, revocation: NOT_CHECKED })
  })

  it('accepts a credential without credentialStatus', async () => {
    verifyBitstringMock.mockResolvedValue(NOT_CHECKED)

    const result = await controller.verifyCredential(makeRequest(), { credential: dataIntegrity })

    expect(result).toMatchObject({ isValid: true, revocation: NOT_CHECKED })
  })

  it.each([
    ['expired', { validUntil: offset(-60_000) }, 'expired on'],
    ['not valid yet', { validFrom: offset(60_000) }, 'not valid before'],
    ['with an unreadable date', { validUntil: 'soon' }, 'not a valid date'],
    ['with a date that does not exist', { validFrom: '2023-02-29T00:00:00Z' }, 'not a valid date'],
    [
      'with a reversed period inside the clock skew',
      { validFrom: offset(5_000), validUntil: offset(-5_000) },
      'is after validUntil',
    ],
  ])('marks a DataIntegrityProof credential %s as invalid', async (_name, period, message) => {
    const result = await controller.verifyCredential(makeRequest(), { credential: { ...dataIntegrity, ...period } })

    expect(result).toMatchObject({
      isValid: false,
      verified: false,
      error: { message: expect.stringContaining(message) },
    })
  })

  it('accepts February 29 of a leap year', async () => {
    const credential = { ...dataIntegrity, validFrom: '2024-02-29T00:00:00Z' }

    expect(await controller.verifyCredential(makeRequest(), { credential })).toMatchObject({ isValid: true })
  })

  it('accepts a DataIntegrityProof credential within its validity period and the clock skew', async () => {
    const credential = { ...dataIntegrity, validFrom: offset(5_000), validUntil: offset(60_000) }

    expect(await controller.verifyCredential(makeRequest(), { credential })).toMatchObject({ isValid: true })
  })

  it.each([
    ['null', null],
    ['a string', 'did:web:issuer.example'],
    ['a list of strings', ['did:web:issuer.example']],
    ['an x509 entry', [{ method: 'x509', issuance: ['MII'] }]],
    ['an empty issuance', [{ method: 'did', issuance: '' }]],
  ])('refuses trustedIssuers that is %s', async (_name, trustedIssuers) => {
    const request = makeRequest()

    // The mocked ErrorHandlingService returns the error, which the controller then throws
    await expect(
      controller.verifyCredential(request, { credential: V1_CREDENTIAL, trustedIssuers }),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('"trustedIssuers" must be') })
    expect(request.agent.w3cCredentials.verifyCredential).not.toHaveBeenCalled()
  })
})

describe('POST /agent/credential/verify with an SD-JWT VC', () => {
  it('verifies it with the SD-JWT module and leaves the W3C verifiers alone', async () => {
    const request = makeRequest()

    const result = await new AgentController().verifyCredential(request, { credential: 'a.b.c~' })

    expect(request.agent.sdJwtVc.verify).toHaveBeenCalledWith(expect.objectContaining({ compactSdJwtVc: 'a.b.c~' }))
    expect(request.agent.w3cCredentials.verifyCredential).not.toHaveBeenCalled()
    expect(request.agent.w3cV2Credentials.verifyCredential).not.toHaveBeenCalled()
    expect(verifyBitstringMock).not.toHaveBeenCalled()
    expect(result).toMatchObject({ isValid: true, verified: true, claims: { vct: 'x' } })
  })
})
