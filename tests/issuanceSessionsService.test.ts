import type { Mock } from 'bun:test'

import { CredentialFormat, SignerMethod } from '../src/enums/enum'
import { issuanceSessionService } from '../src/controllers/openid4vc/issuance-sessions/issuance-sessions.service'
import {
  checkAndCreateBitstringStatusList,
  checkAndCreateStatusList,
  revokeBitstringInStatusList,
  revokeCredentialInStatusList,
} from '../src/utils/statusListService'

// The service checks that a VCDM 2.0 ldp_vc issuer key is Ed25519; the test issuer DID has one
jest.mock('@credo-ts/core', () => ({
  getPublicJwkFromVerificationMethod: jest.fn(() => ({ toJson: () => ({ kty: 'OKP', crv: 'Ed25519' }) })),
}))

jest.mock('@credo-ts/openid4vc', () => ({
  OpenId4VcIssuanceSessionRepository: class OpenId4VcIssuanceSessionRepository {},
}))

jest.mock('../src/utils/constant', () => ({ STATUS_LISTS_PATH: 'status-lists' }))

jest.mock('../src/utils/statusListService', () => ({
  checkAndCreateBitstringStatusList: jest.fn(async () => undefined),
  checkAndCreateStatusList: jest.fn(async () => undefined),
  getServerUrl: jest.fn(() => 'https://status.example.com'),
  revokeBitstringInStatusList: jest.fn(async () => undefined),
  revokeCredentialInStatusList: jest.fn(async () => undefined),
}))

const ISSUER_DID = 'did:web:issuer.example'
const ORIGINAL_ENV = { ...process.env }

const repository = {
  findById: jest.fn(),
  findByQuery: jest.fn(),
  update: jest.fn(),
  deleteById: jest.fn(),
}

const createBitstringMock = checkAndCreateBitstringStatusList as Mock<any>
const createStatusMock = checkAndCreateStatusList as Mock<any>
const revokeBitstringMock = revokeBitstringInStatusList as Mock<any>
const revokeStatusMock = revokeCredentialInStatusList as Mock<any>

function makeRequest() {
  const issuer = {
    credentialConfigurationsSupported: {
      'ldp-credential': { format: CredentialFormat.LdpVc, vct: 'degree' },
      'sdjwt-credential': { format: CredentialFormat.VcSdJwt, vct: 'identity' },
    },
  }
  const offerResult = { credentialOffer: { offer: true }, issuanceSession: { id: 'session-1' } }

  return {
    agent: {
      context: { contextCorrelationId: 'test' },
      dids: {
        resolveDidDocument: jest.fn(async () => ({
          verificationMethod: [{ id: `${ISSUER_DID}#key-1`, type: 'Ed25519VerificationKey2018' }],
        })),
      },
      modules: {
        openid4vc: {
          issuer: {
            getIssuerByIssuerId: jest.fn(async () => issuer),
            createCredentialOffer: jest.fn(async () => offerResult),
          },
        },
      },
      dependencyManager: { resolve: jest.fn(() => repository) },
    },
  } as any
}

function statusListDetails() {
  return { listId: 'list-1', index: 7, listSize: 131072 }
}

beforeEach(() => {
  jest.clearAllMocks()
  // clearAllMocks keeps queued mockResolvedValueOnce values, which would leak into the next test.
  repository.findById.mockReset()
  process.env.STATUS_LIST_SERVER_URL = 'https://status.example.com'
})

afterAll(() => {
  process.env = { ...ORIGINAL_ENV }
})

describe('IssuanceSessionsService.createCredentialOffer', () => {
  it('uses a bitstring status entry and records the mechanism for JSON-LD credentials', async () => {
    const request = makeRequest()
    const options: any = {
      publicIssuerId: 'issuer-1',
      isRevocable: true,
      version: 'v2.0',
      credentials: [
        {
          credentialSupportedId: 'ldp-credential',
          format: CredentialFormat.LdpVc,
          payload: {
            '@context': 'https://www.w3.org/2018/credentials/v1',
            credentialSubject: { id: 'did:web:holder.example' },
            issuanceDate: '2024-01-01T00:00:00Z',
          },
          signerOptions: { method: SignerMethod.Did, did: ISSUER_DID },
          statusListDetails: statusListDetails(),
        },
      ],
    }

    await issuanceSessionService.createCredentialOffer(options, request)

    expect(createBitstringMock).toHaveBeenCalledWith(request.agent, 'list-1', ISSUER_DID, 131072)
    expect(createStatusMock).not.toHaveBeenCalled()
    expect(options.issuanceMetadata.StatusListInfo).toEqual([
      {
        credentialSupportedId: 'ldp-credential',
        listId: 'list-1',
        index: 7,
        issuerDid: ISSUER_DID,
        position: 0,
        mechanism: 'bitstring',
      },
    ])
    expect(options.issuanceMetadata.credentials[0].payload.credentialStatus).toEqual({
      id: 'https://status.example.com/status-lists/list-1#7',
      type: 'BitstringStatusListEntry',
      statusPurpose: 'revocation',
      statusListIndex: '7',
      statusListCredential: 'https://status.example.com/status-lists/list-1',
    })
    expect(options.issuanceMetadata.credentials[0].payload.status).toBeUndefined()
  })

  it('keeps the SD-JWT status_list block and legacy revoker for SD-JWT credentials', async () => {
    const request = makeRequest()
    const options: any = {
      publicIssuerId: 'issuer-1',
      isRevocable: true,
      credentials: [
        {
          credentialSupportedId: 'sdjwt-credential',
          format: CredentialFormat.VcSdJwt,
          payload: {},
          signerOptions: { method: SignerMethod.Did, did: ISSUER_DID },
          statusListDetails: statusListDetails(),
        },
      ],
    }

    await issuanceSessionService.createCredentialOffer(options, request)

    expect(createStatusMock).toHaveBeenCalledWith(request.agent, 'list-1', ISSUER_DID, 131072)
    expect(createBitstringMock).not.toHaveBeenCalled()
    expect(options.issuanceMetadata.credentials[0].payload.status).toEqual({
      status_list: { uri: 'https://status.example.com/status-lists/list-1', idx: 7 },
    })
    expect(options.issuanceMetadata.StatusListInfo[0].mechanism).toBeUndefined()
  })

  it('keeps StatusListInfo in credentials order with a position, even when status lists resolve out of order', async () => {
    const request = makeRequest()
    // Make the first credential's status list creation finish last.
    createStatusMock.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 20)))
    const sdJwt = (listId: string, index: number) => ({
      credentialSupportedId: 'sdjwt-credential',
      format: CredentialFormat.VcSdJwt,
      payload: {},
      signerOptions: { method: SignerMethod.Did, did: ISSUER_DID },
      statusListDetails: { listId, index, listSize: 131072 },
    })
    const options: any = {
      publicIssuerId: 'issuer-1',
      isRevocable: true,
      credentials: [sdJwt('list-a', 1), sdJwt('list-a', 2), sdJwt('list-b', 3)],
    }

    await issuanceSessionService.createCredentialOffer(options, request)

    expect(
      options.issuanceMetadata.StatusListInfo.map((info: any) => [info.position, info.listId, info.index]),
    ).toEqual([
      [0, 'list-a', 1],
      [1, 'list-a', 2],
      [2, 'list-b', 3],
    ])
    expect(options.issuanceMetadata.credentials.map((c: any) => c.payload.status.status_list.idx)).toEqual([1, 2, 3])
  })
})

describe('IssuanceSessionsService.revokeBySessionId', () => {
  const request = makeRequest()

  it('dispatches each status entry by its stored mechanism', async () => {
    repository.findById.mockResolvedValueOnce({
      issuanceMetadata: {
        StatusListInfo: [
          { listId: 'bitstring-list', index: 1, issuerDid: ISSUER_DID, mechanism: 'bitstring' },
          { listId: 'sdjwt-list', index: 2, issuerDid: ISSUER_DID },
        ],
      },
    })

    await expect(issuanceSessionService.revokeBySessionId(request, 'session-1')).resolves.toEqual({
      message: 'Credentials in session revoked successfully',
      revoked: [
        { credentialSupportedId: undefined, listId: 'bitstring-list', index: 1, mechanism: 'bitstring' },
        { credentialSupportedId: undefined, listId: 'sdjwt-list', index: 2, mechanism: 'token' },
      ],
    })

    expect(revokeBitstringMock).toHaveBeenCalledWith(request.agent, 'bitstring-list', 1, ISSUER_DID)
    expect(revokeStatusMock).toHaveBeenCalledWith(request.agent, 'sdjwt-list', 2, ISSUER_DID)
    expect(revokeBitstringMock.mock.invocationCallOrder[0]).toBeLessThan(revokeStatusMock.mock.invocationCallOrder[0])
  })

  const sessionRecord = () => ({
    issuanceMetadata: {
      StatusListInfo: [
        {
          credentialSupportedId: 'ldp',
          listId: 'bs-list',
          index: 1,
          issuerDid: ISSUER_DID,
          mechanism: 'bitstring',
          position: 0,
        },
        { credentialSupportedId: 'sd', listId: 'tok-list', index: 2, issuerDid: ISSUER_DID, position: 1 },
        { credentialSupportedId: 'sd', listId: 'tok-list', index: 3, issuerDid: ISSUER_DID, position: 2 },
      ],
    },
  })

  it('revokes every entry when the body has no entries', async () => {
    repository.findById.mockResolvedValueOnce(sessionRecord())

    const result = await issuanceSessionService.revokeBySessionId(request, 'session-1', {})

    expect(result.message).toBe('Credentials in session revoked successfully')
    expect(result.revoked.map((r) => r.index)).toEqual([1, 2, 3])
    expect(revokeBitstringMock).toHaveBeenCalledTimes(1)
    expect(revokeStatusMock).toHaveBeenCalledTimes(2)
  })

  it('revokes only the selected entries with the stored mechanism', async () => {
    repository.findById.mockResolvedValueOnce(sessionRecord())

    const result = await issuanceSessionService.revokeBySessionId(request, 'session-1', {
      entries: [
        { listId: 'tok-list', index: 3 },
        { listId: 'bs-list', index: 1 },
      ],
    })

    expect(result.revoked).toEqual([
      { credentialSupportedId: 'ldp', listId: 'bs-list', index: 1, mechanism: 'bitstring' },
      { credentialSupportedId: 'sd', listId: 'tok-list', index: 3, mechanism: 'token' },
    ])
    expect(revokeBitstringMock).toHaveBeenCalledTimes(1)
    expect(revokeBitstringMock).toHaveBeenCalledWith(request.agent, 'bs-list', 1, ISSUER_DID)
    expect(revokeStatusMock).toHaveBeenCalledTimes(1)
    expect(revokeStatusMock).toHaveBeenCalledWith(request.agent, 'tok-list', 3, ISSUER_DID)
  })

  it('rejects with 400 and flips nothing when any entry is not in the session', async () => {
    repository.findById.mockResolvedValueOnce(sessionRecord())

    await expect(
      issuanceSessionService.revokeBySessionId(request, 'session-1', {
        entries: [
          { listId: 'bs-list', index: 1 },
          { listId: 'tok-list', index: 99 },
        ],
      }),
    ).rejects.toMatchObject({ statusCode: 400 })

    expect(revokeBitstringMock).not.toHaveBeenCalled()
    expect(revokeStatusMock).not.toHaveBeenCalled()
  })

  it.each([
    [{ entries: [] }],
    [{ entries: null }],
    [{ entries: Array.from({ length: 101 }, (_, index) => ({ listId: 'bs-list', index })) }],
    [{ entries: [{ listId: 'bs-list', index: -1 }] }],
    [{ entries: [{ listId: 'bs-list', index: 1.5 }] }],
    [{ entries: [{ index: 1 }] }],
    [{ entries: [{ credentialSupportedId: 'ldp' }] }],
  ])('rejects malformed entries %j with 400', async (body) => {
    repository.findById.mockResolvedValueOnce(sessionRecord())

    await expect(issuanceSessionService.revokeBySessionId(request, 'session-1', body as any)).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(revokeBitstringMock).not.toHaveBeenCalled()
    expect(revokeStatusMock).not.toHaveBeenCalled()
  })

  it('rejects a body that is not JSON instead of revoking the whole session', async () => {
    repository.findById.mockResolvedValueOnce(sessionRecord())
    const textRequest = {
      ...request,
      headers: { 'content-type': 'text/plain', 'content-length': '42' },
      is: (type: string) => (type === 'application/json' ? false : null),
    } as any

    await expect(issuanceSessionService.revokeBySessionId(textRequest, 'session-1', undefined)).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(revokeBitstringMock).not.toHaveBeenCalled()
    expect(revokeStatusMock).not.toHaveBeenCalled()
  })

  it('revokes the whole session for a JSON body without entries', async () => {
    repository.findById.mockResolvedValueOnce(sessionRecord())
    const jsonRequest = {
      ...request,
      headers: { 'content-type': 'application/json', 'content-length': '2' },
      is: (type: string) => (type === 'application/json' ? 'application/json' : false),
    } as any

    const result = await issuanceSessionService.revokeBySessionId(jsonRequest, 'session-1', {})

    expect(result.revoked.map((r) => r.index)).toEqual([1, 2, 3])
  })

  describe('REVOKE_MAX_ENTRIES', () => {
    const configured = process.env.REVOKE_MAX_ENTRIES
    const select = (count: number) => ({
      entries: Array.from({ length: count }, (_, index) => ({ listId: 'other-list', index })),
    })
    const tooMany = (max: number) => ({ statusCode: 400, message: `entries may select at most ${max} credentials` })

    afterEach(() => {
      if (configured === undefined) delete process.env.REVOKE_MAX_ENTRIES
      else process.env.REVOKE_MAX_ENTRIES = configured
    })

    it('limits the entries to the configured number', async () => {
      process.env.REVOKE_MAX_ENTRIES = '2'

      await expect(issuanceSessionService.revokeBySessionId(request, 'session-1', select(3))).rejects.toMatchObject(
        tooMany(2),
      )
      expect(revokeBitstringMock).not.toHaveBeenCalled()
      expect(revokeStatusMock).not.toHaveBeenCalled()
    })

    it('accepts more than the default when configured', async () => {
      process.env.REVOKE_MAX_ENTRIES = '150'
      repository.findById.mockResolvedValueOnce(sessionRecord())

      // Past the limit check: rejected only because the entries are not in the session.
      await expect(issuanceSessionService.revokeBySessionId(request, 'session-1', select(150))).rejects.toMatchObject({
        message: expect.stringContaining('Entries not found in issuance session'),
      })
    })

    it.each(['', '0', '-1', '1.5', 'many'])('falls back to 100 when set to %j', async (value) => {
      process.env.REVOKE_MAX_ENTRIES = value

      await expect(issuanceSessionService.revokeBySessionId(request, 'session-1', select(101))).rejects.toMatchObject(
        tooMany(100),
      )
    })
  })

  it.each([
    ['an index stored as text', { listId: 'tok-list', index: '2' }],
    ['a list id stored as a number', { listId: 7, index: 2 }],
  ])('does not match %s and revokes nothing', async (_, stored) => {
    repository.findById.mockResolvedValueOnce({
      issuanceMetadata: {
        StatusListInfo: [
          { listId: 'bs-list', index: 1, issuerDid: ISSUER_DID, mechanism: 'bitstring' },
          { ...stored, issuerDid: ISSUER_DID },
        ],
      },
    })

    await expect(
      issuanceSessionService.revokeBySessionId(request, 'session-1', {
        entries: [
          { listId: 'bs-list', index: 1 },
          { listId: String(stored.listId), index: 2 },
        ],
      }),
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(revokeBitstringMock).not.toHaveBeenCalled()
    expect(revokeStatusMock).not.toHaveBeenCalled()
  })

  it('revokes duplicated entries only once', async () => {
    repository.findById.mockResolvedValueOnce(sessionRecord())

    const result = await issuanceSessionService.revokeBySessionId(request, 'session-1', {
      entries: [
        { listId: 'tok-list', index: 2 },
        { listId: 'tok-list', index: 2 },
      ],
    })

    expect(result.revoked).toEqual([{ credentialSupportedId: 'sd', listId: 'tok-list', index: 2, mechanism: 'token' }])
    expect(revokeStatusMock).toHaveBeenCalledTimes(1)
    expect(revokeBitstringMock).not.toHaveBeenCalled()
  })
})
