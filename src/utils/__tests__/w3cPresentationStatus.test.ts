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

  it('reads the credential enveloped in a VCDM 2.0 vp+jwt or vp+sd-jwt', () => {
    const jwt = { envelopedCredential: { claimFormat: 'vc+jwt', encoded: 'h.p.s' } }
    const sdJwt = {
      envelopedCredential: {
        claimFormat: 'vc+sd-jwt',
        encoded: 'h.p.s~d~',
        resolvedCredential: { toJSON: () => credential('sd') },
      },
    }
    expect(extractPresentationCredentials({ resolvedPresentation: { verifiableCredential: [jwt, sdJwt] } })).toEqual([
      'h.p.s',
      credential('sd'),
    ])
  })
})

describe('verifyW3cPresentationStatus', () => {
  it('passes when no credential is revoked', async () => {
    verifyMock.mockResolvedValue({ checked: true, revoked: false, verified: true })
    const presentation = { verifiableCredential: [credential('a'), credential('b')] }
    await expect(verifyW3cPresentationStatus(agentContext, { presentation })).resolves.toEqual({ verified: true })
    expect(verifyMock).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['no credential it can find', {}],
    ['a plain EnvelopedVerifiableCredential', { verifiableCredential: [{ type: 'EnvelopedVerifiableCredential' }] }],
    ['one unreadable credential', { verifiableCredential: [credential('a'), 42] }],
  ])('fails a presentation with %s', async (_, presentation) => {
    verifyMock.mockResolvedValue({ checked: false, revoked: false, verified: true })
    const result = await verifyW3cPresentationStatus(agentContext, { presentation })
    expect(result.verified).toBe(false)
    expect(result.reason).toContain('could not be checked')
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
