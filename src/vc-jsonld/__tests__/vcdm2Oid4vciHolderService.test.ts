import { Vcdm2CredentialRecord } from '../vcdm2CredentialRecord'
import { Vcdm2OpenId4vciHolderService } from '../vcdm2Oid4vciHolderService'
import { verifyV2Credential } from '../verifyV2Credential'

jest.mock('@credo-ts/core', () => {
  class W3cV2CredentialRecord {
    public readonly type = 'W3cV2CredentialRecord'
    public multiInstanceState = 'SingleInstanceUnused'
    public _tags: Record<string, unknown> = {}
    public credentialInstances: Array<{ credential: string }> = []

    public constructor(props?: { credentialInstances: Array<{ credential: string }> }) {
      if (props) this.credentialInstances = props.credentialInstances
    }
  }
  return {
    W3cV2CredentialRecord,
    W3cCredentialService: class W3cCredentialService {},
    W3cV2CredentialService: class W3cV2CredentialService {},
    InjectionSymbols: { Logger: 'Logger' },
    CredoError: Error,
    ClaimFormat: { LdpVc: 'ldp_vc' },
    asArray: (value: unknown) => (value === undefined ? [] : Array.isArray(value) ? value : [value]),
  }
})
jest.mock('@credo-ts/openid4vc', () => ({
  OpenId4VciHolderService: class OpenId4VciHolderService {
    public async handleCredentialResponse() {
      return { record: { type: 'fallback' } }
    }
  },
}))
jest.mock('tsyringe', () => ({
  inject: () => () => undefined,
  injectable: () => () => undefined,
}))
jest.mock('../verifyV2Credential', () => ({ verifyV2Credential: jest.fn() }))
jest.mock('../../utils/bitstringStatusVerifier', () => ({ verifyBitstringStatus: jest.fn() }))

const credential = {
  '@context': ['https://www.w3.org/ns/credentials/v2', 'https://w3id.org/security/suites/ed25519-2018/v1'],
  type: ['VerifiableCredential', 'urn:example:ldp-vc-degree'],
  issuer: { id: 'did:key:issuer' },
  credentialSubject: { id: 'did:key:holder' },
  validFrom: '2026-11-30T11:09:24.355Z',
  proof: { type: 'Ed25519Signature2018', jws: 'header..signature' },
}

const createService = () => new Vcdm2OpenId4vciHolderService({} as never, {} as never, {} as never)

describe('Vcdm2OpenId4vciHolderService.handleCredentialResponse', () => {
  beforeEach(() => {
    jest
      .mocked(verifyV2Credential)
      .mockReset()
      .mockResolvedValue({ isValid: true, validations: {} } as never)
  })

  it('returns a VCDM 2.0 record whose firstCredential can be read', async () => {
    const result = await (createService() as any).handleCredentialResponse(
      {},
      { credentials: [{ credential }], notification_id: 'notification-1' },
      { format: 'ldp_vc', credentialConfigurationId: 'VCDM2 Revocable LDP VC-ldp-vc' },
    )

    expect(result.record).toBeInstanceOf(Vcdm2CredentialRecord)
    expect(result.record.firstCredential).toMatchObject({
      claimFormat: 'ldp_vc',
      resolvedCredential: { credentialSubjectIds: ['did:key:holder'] },
    })
    expect(result.notificationId).toBe('notification-1')
    expect(verifyV2Credential).toHaveBeenCalledWith({}, { credential })
  })

  it('delegates non-ldp_vc formats to Credo', async () => {
    const result = await (createService() as any).handleCredentialResponse(
      {},
      { credential },
      { format: 'jwt_vc_json' },
    )

    expect(result).toEqual({ record: { type: 'fallback' } })
    expect(verifyV2Credential).not.toHaveBeenCalled()
  })
})
