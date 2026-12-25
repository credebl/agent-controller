import type { Mock } from 'bun:test'

import { verifyBitstringStatus } from '../bitstringStatusVerifier'
import { extractPresentationCredentials, verifyW3cPresentationStatus } from '../w3cPresentationStatus'

jest.mock('../bitstringStatusVerifier', () => ({
  verifyBitstringStatus: jest.fn(),
}))

const verifyMock = verifyBitstringStatus as Mock<any>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const agentContext = { config: { logger: { info: jest.fn() } } } as any
const LIST = 'https://status.example/status-lists/list-1'

const credential = (id: string) => ({ id, credentialStatus: { type: 'BitstringStatusListEntry' } })

beforeEach(() => verifyMock.mockReset())

describe('extractPresentationCredentials', () => {
  it('reads JSON-LD, JWT and class instances', () => {
    expect(extractPresentationCredentials({ verifiableCredential: credential('a') })).toEqual([credential('a')])
    expect(
      extractPresentationCredentials({
        presentation: { verifiableCredential: [{ serializedJwt: 'h.p.s' }, { toJson: () => credential('b') }] },
      }),
    ).toEqual(['h.p.s', credential('b')])
    expect(extractPresentationCredentials({ toJson: () => ({ verifiableCredential: ['x.y.z'] }) })).toEqual(['x.y.z'])
    expect(
      extractPresentationCredentials({ securedPresentation: { verifiableCredential: [credential('v2')] } }),
    ).toEqual([credential('v2')])
    expect(
      extractPresentationCredentials({
        verifiableCredential: [
          { claimFormat: 'ldp_vc', jsonCredential: credential('v2-ldp'), credentialSubjectIds: [] },
        ],
      }),
    ).toEqual([credential('v2-ldp')])
    expect(extractPresentationCredentials({})).toEqual([])
  })
})

describe('verifyW3cPresentationStatus', () => {
  it('passes when no credential is revoked', async () => {
    verifyMock.mockResolvedValue({ checked: true, revoked: false, verified: true })
    const presentation = { verifiableCredential: [credential('a'), credential('b')] }
    await expect(verifyW3cPresentationStatus(agentContext, { presentation })).resolves.toEqual({ verified: true })
    expect(verifyMock).toHaveBeenCalledTimes(2)
  })

  it('passes a credential without a status entry', async () => {
    verifyMock.mockResolvedValue({ checked: false, revoked: false, verified: true })
    await expect(
      verifyW3cPresentationStatus(agentContext, { presentation: { verifiableCredential: { id: 'a' } } }),
    ).resolves.toEqual({ verified: true })
  })

  it('fails a revoked credential and names the list and index', async () => {
    verifyMock.mockResolvedValueOnce({ checked: true, revoked: false, verified: true }).mockResolvedValueOnce({
      checked: true,
      revoked: true,
      verified: true,
      statusPurpose: 'revocation',
      statusListUri: LIST,
      statusListIndex: 42,
    })
    const result = await verifyW3cPresentationStatus(agentContext, {
      presentation: { verifiableCredential: [credential('a'), credential('b')] },
    })
    expect(result).toEqual({
      verified: false,
      reason: `Credential status is revocation (list ${LIST}, index 42)`,
    })
  })

  it('fails when the status list cannot be read', async () => {
    verifyMock.mockResolvedValue({
      checked: false,
      revoked: false,
      verified: false,
      statusListUri: LIST,
      statusListIndex: 7,
      error: 'Status list request failed with HTTP 404',
    })
    const result = await verifyW3cPresentationStatus(agentContext, {
      presentation: { verifiableCredential: credential('a') },
    })
    expect(result.verified).toBe(false)
    expect(result.reason).toBe(
      `Credential status could not be checked (list ${LIST}, index 7): Status list request failed with HTTP 404`,
    )
  })
})
