import { CredentialFormat, SignerMethod } from '../src/enums/enum'
import { issuanceSessionService } from '../src/controllers/openid4vc/issuance-sessions/issuance-sessions.service'

jest.mock('@credo-ts/core', () => ({
  // The test DID documents carry the key's JWK on the verification method
  getPublicJwkFromVerificationMethod: jest.fn((verificationMethod: { jwk: object }) => ({
    toJson: () => verificationMethod.jwk,
  })),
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

const ED25519 = { kty: 'OKP', crv: 'Ed25519', x: 'x' }
const P256 = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }

const DIDS: Record<string, { type: string; jwk: object }> = {
  'did:key:ed2018': { type: 'Ed25519VerificationKey2018', jwk: ED25519 },
  'did:web:ed2020': { type: 'Ed25519VerificationKey2020', jwk: ED25519 },
  'did:web:jwk2020': { type: 'JsonWebKey2020', jwk: ED25519 },
  'did:web:multikey': { type: 'Multikey', jwk: ED25519 },
  'did:key:p256': { type: 'JsonWebKey2020', jwk: P256 },
}

function makeRequest() {
  const issuer = {
    credentialConfigurationsSupported: {
      'ldp-credential': { format: CredentialFormat.LdpVc, vct: 'degree' },
      'jwt-credential': { format: CredentialFormat.JwtVcJsonLd, vct: 'degree' },
    },
  }
  return {
    agent: {
      context: { contextCorrelationId: 'test' },
      dids: {
        resolveDidDocument: jest.fn(async (did: string) => ({
          verificationMethod: [{ id: `${did}#key-1`, ...DIDS[did] }],
        })),
      },
      modules: {
        openid4vc: {
          issuer: {
            getIssuerByIssuerId: jest.fn(async () => issuer),
            createCredentialOffer: jest.fn(async () => ({ credentialOffer: 'offer', issuanceSession: { id: 's1' } })),
          },
        },
      },
    },
  } as any
}

function offer(overrides: Record<string, unknown> = {}, version: 'v2.0' | null = 'v2.0') {
  return {
    publicIssuerId: 'issuer-1',
    ...(version ? { version } : {}),
    credentials: [
      {
        credentialSupportedId: 'ldp-credential',
        format: CredentialFormat.LdpVc,
        signerOptions: { method: SignerMethod.Did, did: 'did:key:ed2018' },
        payload: {
          '@context': ['https://www.w3.org/ns/credentials/v2'],
          type: ['VerifiableCredential'],
          credentialSubject: { name: 'Alice' },
        },
        ...overrides,
      },
    ],
  } as any
}

async function create(options: any) {
  const request = makeRequest()
  await issuanceSessionService.createCredentialOffer(options, request)
  return request.agent.modules.openid4vc.issuer.createCredentialOffer.mock.calls[0][0]
}

describe('IssuanceSessionsService proofType for VCDM 2.0 ldp_vc', () => {
  it.each(['eddsa-jcs-2022', 'Ed25519Signature2018'])('keeps %s on the stored credential', async (proofType) => {
    const created = await create(offer({ proofType }))
    expect(created.issuanceMetadata.credentials[0].proofType).toBe(proofType)
  })

  it('accepts Ed25519Signature2020 for an Ed25519VerificationKey2020 verification method', async () => {
    const created = await create(
      offer({ proofType: 'Ed25519Signature2020', signerOptions: { method: SignerMethod.Did, did: 'did:web:ed2020' } }),
    )
    expect(created.issuanceMetadata.credentials[0].proofType).toBe('Ed25519Signature2020')
  })

  it('accepts an offer without proofType (eddsa-jcs-2022 is used)', async () => {
    const created = await create(offer())
    expect(created.issuanceMetadata.credentials[0].proofType).toBeUndefined()
  })

  it('rejects an unknown proofType', async () => {
    await expect(create(offer({ proofType: 'BbsBlsSignature2020' }))).rejects.toThrow(
      'proofType must be one of eddsa-jcs-2022, Ed25519Signature2018, Ed25519Signature2020',
    )
  })

  it('rejects proofType on a VCDM 1.1 ldp_vc credential', async () => {
    const options = offer({ proofType: 'Ed25519Signature2018' }, null)
    options.credentials[0].payload['@context'] = ['https://www.w3.org/2018/credentials/v1']
    await expect(create(options)).rejects.toThrow('only supported for VCDM 2.0 ldp_vc credentials')
  })

  it('accepts proofType on a VCDM 2.0 payload offered without version (template-driven v2)', async () => {
    const created = await create(offer({ proofType: 'Ed25519Signature2018' }, null))
    expect(created.issuanceMetadata.credentials[0].proofType).toBe('Ed25519Signature2018')
  })

  it('validates the issuer key of a VCDM 2.0 payload offered without version', async () => {
    const options = offer({ signerOptions: { method: SignerMethod.Did, did: 'did:key:p256' } }, null)
    await expect(create(options)).rejects.toThrow('needs an Ed25519 issuer key')
  })

  it('rejects proofType on a jwt_vc_json-ld credential', async () => {
    const options = offer({
      proofType: 'eddsa-jcs-2022',
      credentialSupportedId: 'jwt-credential',
      format: CredentialFormat.JwtVcJsonLd,
    })
    await expect(create(options)).rejects.toThrow('only supported for VCDM 2.0 ldp_vc credentials')
  })

  it('rejects Ed25519Signature2020 for an Ed25519VerificationKey2018 verification method', async () => {
    await expect(create(offer({ proofType: 'Ed25519Signature2020' }))).rejects.toThrow(
      'Ed25519Signature2020 needs an Ed25519VerificationKey2020 verification method',
    )
  })

  it('rejects Ed25519Signature2018 for an Ed25519VerificationKey2020 verification method', async () => {
    const options = offer({
      proofType: 'Ed25519Signature2018',
      signerOptions: { method: SignerMethod.Did, did: 'did:web:ed2020' },
    })
    await expect(create(options)).rejects.toThrow(
      'Ed25519Signature2018 needs an Ed25519VerificationKey2018 verification method, but did:web:ed2020#key-1 is a Ed25519VerificationKey2020. Use Ed25519Signature2020 or eddsa-jcs-2022 with this DID',
    )
  })

  describe.each([
    ['did:web:jwk2020', 'JsonWebKey2020'],
    ['did:web:multikey', 'Multikey'],
  ])('Ed25519 issuer key of %s', (did, type) => {
    const signerOptions = { method: SignerMethod.Did, did }

    it.each(['Ed25519Signature2018', 'Ed25519Signature2020'])('rejects %s', async (proofType) => {
      await expect(create(offer({ proofType, signerOptions }))).rejects.toThrow(
        `but ${did}#key-1 is a ${type}. Use eddsa-jcs-2022 with this DID`,
      )
    })

    it.each([undefined, 'eddsa-jcs-2022'])('accepts proofType %s', async (proofType) => {
      await expect(create(offer({ ...(proofType ? { proofType } : {}), signerOptions }))).resolves.toBeDefined()
    })
  })

  it('accepts eddsa-jcs-2022 for an Ed25519VerificationKey2020 verification method', async () => {
    const options = offer({ signerOptions: { method: SignerMethod.Did, did: 'did:web:ed2020' } })
    await expect(create(options)).resolves.toBeDefined()
  })

  it.each([undefined, 'eddsa-jcs-2022', 'Ed25519Signature2018'])(
    'rejects a non-Ed25519 issuer key (proofType %s)',
    async (proofType) => {
      const options = offer({
        ...(proofType ? { proofType } : {}),
        signerOptions: { method: SignerMethod.Did, did: 'did:key:p256' },
      })
      await expect(create(options)).rejects.toThrow('needs an Ed25519 issuer key, but did:key:p256 uses a EC P-256 key')
    },
  )

  it('does not resolve the issuer DID for a VCDM 1.1 ldp_vc credential', async () => {
    const request = makeRequest()
    const options = offer({ signerOptions: { method: SignerMethod.Did, did: 'did:key:p256' } }, null)
    options.credentials[0].payload['@context'] = ['https://www.w3.org/2018/credentials/v1']
    await issuanceSessionService.createCredentialOffer(options, request)
    expect(request.agent.dids.resolveDidDocument).not.toHaveBeenCalled()
  })

  it.each([
    ['ldp-credential', CredentialFormat.LdpVc],
    ['jwt-credential', CredentialFormat.JwtVcJsonLd],
  ])('keeps the VCDM 1.1 contexts out of a revocable VCDM 2.0 %s offered without version', async (id, format) => {
    process.env.STATUS_LIST_SERVER_URL = 'https://status.example.com'
    try {
      const options = offer({ credentialSupportedId: id, format, statusListDetails: { listId: 'l', index: 1 } }, null)
      const { payload } = (await create({ ...options, isRevocable: true })).issuanceMetadata.credentials[0]
      expect(payload['@context']).toEqual(['https://www.w3.org/ns/credentials/v2'])
      expect(payload.credentialStatus.type).toBe('BitstringStatusListEntry')
    } finally {
      delete process.env.STATUS_LIST_SERVER_URL
    }
  })
})
