import type { Mock } from 'bun:test'

import { ConflictError } from '../../../../errors/errors'
import { verifyBitstringStatus } from '../../../../utils/bitstringStatusVerifier'
import { VerificationSessionsService } from '../verification-sessions.service'

jest.mock('@credo-ts/core', () => ({
  JsonTransformer: { toJSON: (value: unknown) => value },
  Mdoc: class Mdoc {},
  MdocDeviceResponse: class MdocDeviceResponse {},
  TypedArrayEncoder: {},
  W3cJsonLdVerifiablePresentation: class W3cJsonLdVerifiablePresentation {},
  W3cJwtVerifiablePresentation: class W3cJwtVerifiablePresentation {},
  W3cV2JwtVerifiablePresentation: class W3cV2JwtVerifiablePresentation {},
  W3cV2SdJwtVerifiablePresentation: class W3cV2SdJwtVerifiablePresentation {},
  X509Service: class X509Service {},
}))

jest.mock('@credo-ts/openid4vc', () => ({
  OpenId4VcJwtIssuerDid: class OpenId4VcJwtIssuerDid {},
  OpenId4VcVerificationSessionRepository: class OpenId4VcVerificationSessionRepository {},
  OpenId4VcVerificationSessionState: {
    RequestCreated: 'RequestCreated',
    RequestUriRetrieved: 'RequestUriRetrieved',
    ResponseVerified: 'ResponseVerified',
    Error: 'Error',
  },
}))

jest.mock('tsyringe', () => ({
  injectable: () => (target: unknown) => target,
}))

jest.mock('../../../../utils/bitstringStatusVerifier', () => ({
  verifyBitstringStatus: jest.fn(),
}))

const verifyMock = verifyBitstringStatus as Mock<any>
const service = new VerificationSessionsService()
const REVOCATION_METADATA_KEY = 'bitstringStatus'

function makeSession(revocation?: unknown) {
  const data: Record<string, unknown> = revocation ? { [REVOCATION_METADATA_KEY]: revocation } : {}
  return {
    id: 'session-1',
    state: 'ResponseVerified',
    metadata: {
      get: jest.fn((key: string) => data[key] ?? null),
      set: jest.fn((key: string, value: unknown) => {
        data[key] = value
      }),
    },
  } as any
}

function requestReturning(result: unknown, session = makeSession()) {
  const update = jest.fn(async () => undefined)
  const request = {
    agent: {
      context: { contextCorrelationId: 'test' },
      dependencyManager: { resolve: jest.fn(() => ({ update })) },
      modules: {
        openid4vc: {
          verifier: {
            verifyAuthorizationResponse: jest.fn(async () => result),
            getVerificationSessionById: jest.fn(async () => session),
            getVerifiedAuthorizationResponse: jest.fn(async () => ({})),
          },
        },
      },
    },
  } as any

  return Object.assign(request, { update, session })
}

beforeEach(() => {
  jest.clearAllMocks()
  verifyMock.mockImplementation(async (_context: unknown, credential: unknown) => {
    if (credential === 'revoked-jwt') {
      return { checked: true, revoked: true, verified: true, statusListIndex: 1 }
    }
    if (credential === 'unverifiable-jwt') {
      return { checked: true, revoked: false, verified: false, error: 'status list proof failed' }
    }
    return { checked: true, revoked: false, verified: true }
  })
})

describe('VerificationSessionsService.verifyAuthorizationResponse', () => {
  it('aggregates revocation checks across PEX and DCQL presentations', async () => {
    const result = {
      presentationExchange: {
        presentations: {
          proof1: [
            {
              verifiableCredential: [
                { '@context': ['https://www.w3.org/2018/credentials/v1'], credentialStatus: {} },
                { serializedJwt: 'revoked-jwt' },
                { toJson: () => ({ id: 'w3c-json' }) },
              ],
            },
          ],
        },
      },
      dcql: {
        presentations: {
          query1: [{ presentation: { verifiableCredential: 'unverifiable-jwt' } }],
        },
      },
    }
    const request = requestReturning(result)

    const response = await service.verifyAuthorizationResponse(request, {} as any)

    expect(verifyMock).toHaveBeenCalledTimes(4)
    expect(verifyMock.mock.calls.map((call) => call[1])).toEqual([
      { '@context': ['https://www.w3.org/2018/credentials/v1'], credentialStatus: {} },
      'revoked-jwt',
      { id: 'w3c-json' },
      'unverifiable-jwt',
    ])
    expect(response.revocation).toEqual({
      checked: true,
      revoked: true,
      verified: false,
      presentations: [
        {
          presentationIndex: 0,
          credentials: [
            { credentialIndex: 0, checked: true, revoked: false, verified: true },
            { credentialIndex: 1, checked: true, revoked: true, verified: true, statusListIndex: 1 },
            { credentialIndex: 2, checked: true, revoked: false, verified: true },
          ],
        },
        {
          presentationIndex: 1,
          credentials: [
            {
              credentialIndex: 0,
              checked: true,
              revoked: false,
              verified: false,
              error: 'status list proof failed',
            },
          ],
        },
      ],
    })
  })

  it('returns an empty aggregate when no presentation contains credentials', async () => {
    const request = requestReturning({})

    const response = await service.verifyAuthorizationResponse(request, {} as any)

    expect(verifyMock).not.toHaveBeenCalled()
    expect(response.revocation).toEqual({
      checked: false,
      revoked: false,
      verified: true,
      presentations: [],
    })
  })

  it('reads encoded credentials and ignores empty presentation values', async () => {
    const result = {
      dcql: {
        presentations: {
          query1: [
            { verifiableCredential: null },
            { presentation: { verifiableCredential: { encoded: 'encoded-mdoc' } } },
          ],
        },
      },
    }
    const request = requestReturning(result)

    await service.verifyAuthorizationResponse(request, {} as any)

    expect(verifyMock).toHaveBeenCalledTimes(1)
    expect(verifyMock).toHaveBeenCalledWith(request.agent.context, 'encoded-mdoc')
  })

  it('persists the status outcome with the verification session', async () => {
    const result = {
      presentationExchange: {
        presentations: {
          proof1: [{ verifiableCredential: ['revoked-jwt'] }],
        },
      },
    }
    const request = requestReturning(result)

    const response = await service.verifyAuthorizationResponse(request, {
      verificationSessionId: 'session-1',
    } as any)

    expect(response.revocation.revoked).toBe(true)
    expect(request.session.metadata.set).toHaveBeenCalledWith(REVOCATION_METADATA_KEY, response.revocation)
    expect(request.update).toHaveBeenCalledWith(request.agent.context, request.session)
  })
})

describe('VerificationSessionsService.getVerifiedAuthorizationResponse', () => {
  it('exposes the status outcome stored with the session', async () => {
    const storedRevocation = {
      checked: true,
      revoked: true,
      verified: true,
      presentations: [{ presentationIndex: 0, credentials: [{ credentialIndex: 0, revoked: true }] }],
    }
    const request = requestReturning({}, makeSession(storedRevocation))

    const response = await service.getVerifiedAuthorizationResponse(request, 'session-1')

    expect(response.revocation).toEqual(storedRevocation)
  })

  it.each([
    ['vp+jwt', 'W3cV2JwtVerifiablePresentation'],
    ['vp+sd-jwt', 'W3cV2SdJwtVerifiablePresentation'],
  ])('returns a VCDM 2.0 %s in its compact form and as JSON', async (_, className) => {
    const PresentationClass = jest.requireMock('@credo-ts/core')[className]
    const resolvedPresentation = { type: ['VerifiablePresentation'], holder: 'did:example:holder' }
    const presentation = Object.assign(new PresentationClass(), { encoded: 'h.p.s', resolvedPresentation })
    const request = requestReturning({})
    request.agent.modules.openid4vc.verifier.getVerifiedAuthorizationResponse.mockResolvedValue({
      dcql: { presentations: { badge: [presentation] }, presentationResult: {} },
    })

    const response = await service.getVerifiedAuthorizationResponse(request, 'session-1')

    expect(response.presentations).toEqual([{ pretty: resolvedPresentation, encoded: 'h.p.s' }])
    expect(response.dcqlSubmission.vpTokenMapping).toEqual([{ queryCredentialId: 'badge', presentationIndex: 0 }])
  })

  it('reports a failed session as 409 with its error instead of asking credo', async () => {
    const session = Object.assign(makeSession(), {
      state: 'Error',
      errorMessage: 'Credential status is revocation',
    })
    const request = requestReturning({}, session)

    const error = await service.getVerifiedAuthorizationResponse(request, 'session-1').catch((e) => e)

    expect(error).toBeInstanceOf(ConflictError)
    expect(error.statusCode).toBe(409)
    expect(error.message).toBe('Verification session session-1 failed: Credential status is revocation')
    expect(request.agent.modules.openid4vc.verifier.getVerifiedAuthorizationResponse).not.toHaveBeenCalled()
  })

  it('reports a session without a response as 409', async () => {
    const request = requestReturning({}, Object.assign(makeSession(), { state: 'RequestCreated' }))

    await expect(service.getVerifiedAuthorizationResponse(request, 'session-1')).rejects.toThrow(
      new ConflictError('Verification session session-1 has no verified response yet (state: RequestCreated)'),
    )
  })
})
