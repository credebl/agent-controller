const originalUpdateState = jest.fn(async () => undefined)

jest.mock('@credo-ts/openid4vc', () => {
  class OpenId4VcIssuerService {}
  ;(OpenId4VcIssuerService.prototype as any).updateState = (...args: unknown[]) => (originalUpdateState as any)(...args)
  return {
    OpenId4VcIssuerService,
    OpenId4VcIssuanceSessionState: {
      CredentialRequestReceived: 'CredentialRequestReceived',
      CredentialsPartiallyIssued: 'CredentialsPartiallyIssued',
      Error: 'Error',
    },
  }
})

const isRevokedInStatusList = jest.fn()
jest.mock('../statusListService', () => ({
  isRevokedInStatusList: (...args: unknown[]) => (isRevokedInStatusList as any)(...args),
}))

import { OpenId4VcIssuerService } from '@credo-ts/openid4vc'

import { assertCredentialNotRevoked, installRevokedCredentialSessionState } from '../revokedCredentialIssuance'

const agentContext = { config: { logger: { error: jest.fn() } } } as any

const makeSession = (issuedCredentials: string[] = []) =>
  ({
    id: 'session-1',
    issuedCredentials,
    errorMessage: 'refused',
    credentialOfferPayload: { credential_configuration_ids: ['sd', 'ldp'] },
    issuanceMetadata: {
      StatusListInfo: [
        { credentialSupportedId: 'sd', listId: 'token-list', index: 1 },
        { credentialSupportedId: 'ldp', listId: 'bitstring-list', index: 2, mechanism: 'bitstring' },
      ],
    },
  }) as any

const revoke = (...listIds: string[]) =>
  isRevokedInStatusList.mockImplementation((async (listId: string) => listIds.includes(listId)) as any)
/** What Credo's credential endpoint does after a failed request. */
const failSession = (session: unknown) =>
  (new OpenId4VcIssuerService() as any).updateState(agentContext, session, 'Error')

describe('assertCredentialNotRevoked', () => {
  beforeAll(() => installRevokedCredentialSessionState())
  beforeEach(() => {
    originalUpdateState.mockClear()
    isRevokedInStatusList.mockReset()
  })

  it('reads only the entry of the requested credential when it is not revoked', async () => {
    revoke()
    await assertCredentialNotRevoked(agentContext, makeSession(), 'ldp')
    expect(isRevokedInStatusList.mock.calls).toEqual([['bitstring-list', 2, 'bitstring']])
  })

  it('reads no status list for a credential that is not revocable', async () => {
    await assertCredentialNotRevoked(agentContext, { ...makeSession(), issuanceMetadata: {} }, 'sd')
    expect(isRevokedInStatusList).not.toHaveBeenCalled()
  })

  it('closes the session when every credential of the offer is revoked', async () => {
    revoke('token-list', 'bitstring-list')
    const session = makeSession()
    await expect(assertCredentialNotRevoked(agentContext, session, 'sd')).rejects.toMatchObject({
      status: 400,
      errorResponse: { error: 'credential_request_denied' },
    })
    await failSession(session)
    expect(originalUpdateState).toHaveBeenCalledWith(agentContext, session, 'Error')
    expect(session.errorMessage).toBe('refused')
  })

  it.each([
    ['CredentialRequestReceived', []],
    ['CredentialsPartiallyIssued', ['ldp']],
  ])('keeps the session open as %s when issued is %j', async (state, issued) => {
    revoke('token-list')
    const session = makeSession(issued)
    await expect(assertCredentialNotRevoked(agentContext, session, 'sd')).rejects.toBeDefined()
    await failSession(session)
    expect(originalUpdateState).toHaveBeenLastCalledWith(agentContext, session, state)
    expect(session.errorMessage).toBeUndefined()

    // Only for that refusal: a later failure of the same session is an error
    await failSession(session)
    expect(originalUpdateState).toHaveBeenLastCalledWith(agentContext, session, 'Error')
  })

  it('issues nothing and keeps the session open when the status list cannot be read', async () => {
    isRevokedInStatusList.mockImplementation((async () => {
      throw new Error('internal detail')
    }) as any)
    const session = makeSession()
    const error: any = await assertCredentialNotRevoked(agentContext, session, 'sd').catch((e: unknown) => e)
    expect(error).toMatchObject({ status: 500, errorResponse: { error: 'server_error' } })
    expect(JSON.stringify(error.errorResponse)).not.toContain('internal detail')
    await failSession(session)
    expect(originalUpdateState).toHaveBeenCalledWith(agentContext, session, 'CredentialRequestReceived')
  })
})
