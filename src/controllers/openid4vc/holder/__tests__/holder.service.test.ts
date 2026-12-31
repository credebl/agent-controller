import type { Mock } from 'bun:test'

import {
  ClaimFormat,
  DcqlError,
  GenericRecord,
  SdJwtVcRecord,
  W3cV2CredentialRecord,
  W3cV2CredentialRepository,
} from '@credo-ts/core'

import { BadRequestError } from '../../../../errors/errors'
import {
  assertOfferAcceptsHolderDid,
  assertOfferAcceptsNewKeyBinding,
  assertW3cCredentialsBoundToHolderDid,
  getCredentialBindingResolver,
} from '../credentialBindingResolver'
import { HolderService } from '../holder.service'

// Avoid loading Credo's ESM/native dependencies in Jest; only the symbols the service touches are stubbed.
jest.mock('../../../../utils/kms/backend', () => ({
  ASKAR_KMS_BACKEND: 'askar',
  NODE_KMS_BACKEND: 'node',
  selectKmsBackendForCreate: (type: { kty: string; crv?: string }) =>
    type.kty === 'RSA' || (type.kty === 'EC' && type.crv === 'P-521')
      ? { backend: 'node', name: 'node' }
      : { name: 'askar' },
}))
jest.mock('@credo-ts/core', () => ({
  RecordNotFoundError: class RecordNotFoundError extends Error {},
  ClaimFormat: {
    SdJwtDc: 'dc+sd-jwt',
    SdJwtW3cVc: 'vc+sd-jwt',
    DiVc: 'di_vc',
    MsoMdoc: 'mso_mdoc',
  },
  Mdoc: {},
  SdJwtVcRecord: class {},
  MdocRecord: class {},
  W3cCredentialRecord: class {},
  GenericRecord: class {
    public constructor(public props: any) {}
    public get id() {
      return this.props.id
    }
    public get content() {
      return this.props.content
    }
    public getTags() {
      return this.props.tags
    }
  },
  W3cCredentialRepository: class {},
  W3cCredentialService: class {},
  W3cV2CredentialRecord: class {
    public readonly type = 'W3cV2CredentialRecord'
  },
  W3cV2CredentialRepository: class W3cV2CredentialRepository {},
  W3cV2CredentialService: class {},
  DcqlError: class DcqlError extends Error {},
  JsonTransformer: { toJSON: (record: object) => ({ ...record }) },
}))
jest.mock('@credo-ts/openid4vc', () => ({
  preAuthorizedCodeGrantIdentifier: 'urn:ietf:params:oauth:grant-type:pre-authorized_code',
}))
jest.mock('../../../../vc-jsonld/oid4vciV2Holder', () => ({ installOpenId4VciV2LdpHolder: jest.fn() }))
jest.mock('../credentialBindingResolver', () => ({
  getCredentialBindingResolver: jest.fn(),
  assertOfferAcceptsHolderDid: jest.fn(),
  assertOfferAcceptsNewKeyBinding: jest.fn(),
  assertW3cCredentialsBoundToHolderDid: jest.fn(),
}))

/** Resolves the VCDM 1.1 W3C repository to `findByQuery`, and the VCDM 2.0 one to `v2Records`. */
const resolveRepositories = (findByQuery: Mock<any>, v2Records: unknown[] = []) =>
  jest.fn((token: unknown) =>
    token === W3cV2CredentialRepository
      ? { findByQuery: jest.fn().mockResolvedValue(v2Records), findById: jest.fn().mockResolvedValue(null) }
      : { findByQuery },
  )

describe('HolderService pagination and search', () => {
  let holderService: HolderService

  beforeEach(() => {
    holderService = new HolderService()
  })

  const createMockRecord = (tags: Record<string, unknown> = {}, extra: any = {}) => {
    return {
      getTags: () => tags,
      ...extra,
    } as any
  }

  describe('getSdJwtCredentials', () => {
    it('should return all records when no query params provided', async () => {
      const records = [createMockRecord({ vct: 'https://example.com/vct1' })]
      const agentReq: any = {
        agent: {
          sdJwtVc: {
            findAllByQuery: jest.fn().mockResolvedValue(records),
          },
        },
      }

      const result = await holderService.getSdJwtCredentials(agentReq, {})
      expect(result).toEqual(records)
      expect(agentReq.agent.sdJwtVc.findAllByQuery).toHaveBeenCalledWith({})
    })

    it('should build tag query from filters', async () => {
      const records: any[] = []
      const agentReq: any = {
        agent: {
          sdJwtVc: {
            findAllByQuery: jest.fn().mockResolvedValue(records),
          },
        },
      }

      await holderService.getSdJwtCredentials(agentReq, { credentialType: 'sd-jwt-vc', vct: 'vct1' })
      expect(agentReq.agent.sdJwtVc.findAllByQuery).toHaveBeenCalledWith({
        credentialType: 'sd-jwt-vc',
        vct: 'vct1',
      })
    })

    it('should paginate results with defaults and metadata', async () => {
      const records = Array.from({ length: 25 }, (_, i) => createMockRecord({ name: `cred${i}` }))
      const agentReq: any = {
        agent: {
          sdJwtVc: {
            findAllByQuery: jest.fn().mockResolvedValue(records),
          },
        },
      }

      const result: any = await holderService.getSdJwtCredentials(agentReq, { page: 1 })
      expect(result.data).toHaveLength(20)
      expect(result.pagination.page).toBe(1)
      expect(result.pagination.pageSize).toBe(20)
      expect(result.pagination.total).toBe(25)
      expect(result.pagination.totalPages).toBe(2)
      expect(result.pagination.hasNextPage).toBe(true)
      expect(result.pagination.hasPreviousPage).toBe(false)
    })

    it('should search by q in allowlisted tags', async () => {
      const records = [
        createMockRecord({ name: 'University Degree', issuer: 'University' }),
        createMockRecord({ name: 'Driving License', issuer: 'DMV' }),
      ]
      const agentReq: any = {
        agent: {
          sdJwtVc: {
            findAllByQuery: jest.fn().mockResolvedValue(records),
          },
        },
      }

      const result: any = await holderService.getSdJwtCredentials(agentReq, { q: 'degree' })
      expect(result.data).toHaveLength(1)
      expect(result.data[0].tags.name).toBe('University Degree')
    })

    it('should search across multiple fields case-insensitively', async () => {
      const records = [
        createMockRecord({ issuer: 'Example Corp', reference: 'ref123' }),
        createMockRecord({ issuer: 'Other', reference: 'xyz' }),
      ]
      const agentReq: any = {
        agent: {
          sdJwtVc: {
            findAllByQuery: jest.fn().mockResolvedValue(records),
          },
        },
      }

      const result: any = await holderService.getSdJwtCredentials(agentReq, { q: 'EXAMPLE' })
      expect(result.data).toHaveLength(1)
    })

    it('should handle array tags in search', async () => {
      const records = [
        createMockRecord({ types: ['BachelorDegree', 'Education'] }),
        createMockRecord({ types: ['ID'] }),
      ]
      const findByQuery = jest.fn().mockResolvedValue(records)
      const agentReq: any = {
        agent: {
          genericRecords: { findAllByQuery: jest.fn().mockResolvedValue([]) },
          dependencyManager: {
            resolve: resolveRepositories(findByQuery),
          },
        },
      }

      // `types` is a searchable tag for W3C credentials only
      const result: any = await holderService.getW3cCredentials(agentReq, { q: 'bachelor' })
      expect(result.data).toHaveLength(1)
    })

    it('should validate page size max limit', async () => {
      const records = [createMockRecord({})]
      const agentReq: any = {
        agent: {
          sdJwtVc: {
            findAllByQuery: jest.fn().mockResolvedValue(records),
          },
        },
      }

      await expect(holderService.getSdJwtCredentials(agentReq, { pageSize: 101 })).rejects.toThrow(
        'Invalid pageSize. pageSize must be an integer between 1 and 100',
      )
    })

    it('should validate page minimum', async () => {
      const records = [createMockRecord({})]
      const agentReq: any = {
        agent: {
          sdJwtVc: {
            findAllByQuery: jest.fn().mockResolvedValue(records),
          },
        },
      }

      await expect(holderService.getSdJwtCredentials(agentReq, { page: 0 })).rejects.toThrow(
        'Invalid page. page must be an integer >= 1',
      )
    })

    it('should include filters in response', async () => {
      const records = [createMockRecord({})]
      const agentReq: any = {
        agent: {
          sdJwtVc: {
            findAllByQuery: jest.fn().mockResolvedValue(records),
          },
        },
      }

      const result: any = await holderService.getSdJwtCredentials(agentReq, {
        page: 1,
        credentialType: 'sd-jwt-vc',
        q: 'test',
      })
      expect(result.filters).toBeDefined()
      expect(result.filters.credentialType).toBe('sd-jwt-vc')
      expect(result.filters.q).toBe('test')
    })

    it('should handle records without tags in search gracefully', async () => {
      const records = [createMockRecord(undefined), { name: 'test-cred', getTags: () => undefined } as any]
      const agentReq: any = {
        agent: {
          sdJwtVc: {
            findAllByQuery: jest.fn().mockResolvedValue(records),
          },
        },
      }

      const result: any = await holderService.getSdJwtCredentials(agentReq, { q: 'test' })
      expect(result.data.length).toBeGreaterThanOrEqual(0)
    })
  })

  describe('getMdocCredentials', () => {
    it('should build tag query with docType', async () => {
      const records: any[] = []
      const agentReq: any = {
        agent: {
          mdoc: {
            findAllByQuery: jest.fn().mockResolvedValue(records),
          },
        },
      }

      await holderService.getMdocCredentials(agentReq, { docType: 'org.iso.18013.5.1.mDL' })
      expect(agentReq.agent.mdoc.findAllByQuery).toHaveBeenCalledWith({ docType: 'org.iso.18013.5.1.mDL' })
    })

    it('should paginate mdoc credentials', async () => {
      const records = Array.from({ length: 15 }, (_, i) => createMockRecord({ docType: 'mDL' }))
      const agentReq: any = {
        agent: {
          mdoc: {
            findAllByQuery: jest.fn().mockResolvedValue(records),
          },
        },
      }

      const result: any = await holderService.getMdocCredentials(agentReq, { page: 2, pageSize: 5 })
      expect(result.pagination.page).toBe(2)
      expect(result.pagination.pageSize).toBe(5)
      expect(result.data).toHaveLength(5)
      expect(result.pagination.hasPreviousPage).toBe(true)
    })
  })

  describe('getW3cCredentials', () => {
    it('should use repository and build tag query with types', async () => {
      const records: any[] = []
      const findByQuery = jest.fn().mockResolvedValue(records)
      const agentReq: any = {
        agent: {
          genericRecords: { findAllByQuery: jest.fn().mockResolvedValue([]) },
          dependencyManager: {
            resolve: resolveRepositories(findByQuery),
          },
        },
      }

      await holderService.getW3cCredentials(agentReq, { types: 'VerifiableCredential,UniversityDegreeCredential' })
      expect(agentReq.agent.dependencyManager.resolve).toHaveBeenCalled()
      expect(findByQuery).toHaveBeenCalled()
    })

    it('should paginate w3c credentials', async () => {
      const records = Array.from({ length: 3 }, () => createMockRecord({ credentialType: 'w3c-vc' }))
      const findByQuery = jest.fn().mockResolvedValue(records)
      const agentReq: any = {
        agent: {
          genericRecords: { findAllByQuery: jest.fn().mockResolvedValue([]) },
          dependencyManager: {
            resolve: resolveRepositories(findByQuery),
          },
        },
      }

      const result: any = await holderService.getW3cCredentials(agentReq, { pageSize: 10 })
      expect(result.data).toHaveLength(3)
      expect(result.pagination.pageSize).toBe(10)
    })
  })
})

describe('HolderService requestCredential', () => {
  const offeredIds = ['IecSdJwt', 'IecLdp']
  const metadata = {
    credentialIssuer: {
      credential_issuer: 'https://issuer.example.com',
      notification_endpoint: 'https://issuer.example.com/notification',
    },
  }

  const createAgentReq = (
    options: {
      credentials?: any[]
      credentialOffer?: any
    } = {},
  ) => {
    const holder = {
      resolveCredentialOffer: jest.fn().mockResolvedValue(
        options.credentialOffer ?? {
          metadata,
          credentialOfferPayload: {
            credential_configuration_ids: offeredIds,
            grants: { 'urn:ietf:params:oauth:grant-type:pre-authorized_code': {} },
          },
        },
      ),
      requestToken: jest.fn().mockResolvedValue({ accessToken: 'token' }),
      requestCredentials: jest.fn().mockResolvedValue({ credentials: options.credentials ?? [] }),
      sendNotification: jest.fn().mockResolvedValue(undefined),
    }
    const agentReq = {
      agent: {
        context: 'agentContext',
        config: { logger: { warn: jest.fn() } },
        modules: { openid4vc: { holder } },
        w3cCredentials: { store: jest.fn(async ({ record }: any) => record) },
        w3cV2Credentials: { store: jest.fn(async ({ record }: any) => record) },
        mdoc: { store: jest.fn(async ({ record }: any) => record) },
        sdJwtVc: { store: jest.fn(async ({ record }: any) => record) },
        genericRecords: {
          save: jest.fn(async (record: any) => record),
          findAllByQuery: jest.fn().mockResolvedValue([]),
          findById: jest.fn().mockResolvedValue(null),
          deleteById: jest.fn().mockResolvedValue(undefined),
        },
      },
    } as any
    return { agentReq, holder }
  }

  beforeEach(() => {
    jest.mocked(getCredentialBindingResolver).mockReset()
    jest.mocked(assertOfferAcceptsHolderDid).mockReset()
    jest.mocked(assertOfferAcceptsNewKeyBinding).mockReset()
    jest.mocked(assertW3cCredentialsBoundToHolderDid).mockReset()
  })

  it('stores a received VCDM 2.0 ldp_vc credential in a generic record', async () => {
    const record = new GenericRecord({
      id: 'v2-id',
      content: { format: 'ldp_vc', vcdm: '2.0', credentials: [{ type: ['VerifiableCredential'] }] },
      tags: { ldpVcV2: 'true', types: ['VerifiableCredential'] },
    } as any)
    const { agentReq } = createAgentReq({ credentials: [{ record }] })

    await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'openid-credential-offer://x' })

    expect(agentReq.agent.genericRecords.save).toHaveBeenCalledWith({
      id: 'v2-id',
      content: record.content,
      tags: { ldpVcV2: 'true', types: ['VerifiableCredential'] },
    })
    expect(agentReq.agent.w3cCredentials.store).not.toHaveBeenCalled()
  })

  it('stores a received VCDM 2.0 vc+jwt or Data Integrity credential with the W3C V2 credentials API', async () => {
    const record = new W3cV2CredentialRecord()
    const { agentReq } = createAgentReq({ credentials: [{ record }] })

    await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'openid-credential-offer://x' })

    expect(agentReq.agent.w3cV2Credentials.store).toHaveBeenCalledWith({ record })
    expect(agentReq.agent.w3cCredentials.store).not.toHaveBeenCalled()
  })

  it('requests all offered credentials when credentialsToRequest is not given', async () => {
    const { agentReq, holder } = createAgentReq()

    await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'openid-credential-offer://x' })

    expect(holder.requestCredentials).toHaveBeenCalledWith(
      expect.objectContaining({ credentialConfigurationIds: offeredIds }),
    )
  })

  it('requests only credentialsToRequest when given', async () => {
    const { agentReq, holder } = createAgentReq()

    await new HolderService().requestCredential(agentReq, {
      credentialOfferUri: 'openid-credential-offer://x',
      credentialsToRequest: ['IecSdJwt'],
    })

    expect(holder.requestCredentials).toHaveBeenCalledWith(
      expect.objectContaining({ credentialConfigurationIds: ['IecSdJwt'] }),
    )
  })

  it('rejects credentialsToRequest that are not in the offer before requesting a token', async () => {
    const { agentReq, holder } = createAgentReq()

    await expect(
      new HolderService().requestCredential(agentReq, {
        credentialOfferUri: 'openid-credential-offer://x',
        credentialsToRequest: ['Other'],
      }),
    ).rejects.toThrow('Credentials not in the offer: Other')
    expect(holder.requestToken).not.toHaveBeenCalled()
  })

  it('passes holderDidUrl and bindingPolicy to the binding resolver', async () => {
    const { agentReq } = createAgentReq()

    await new HolderService().requestCredential(agentReq, {
      credentialOfferUri: 'openid-credential-offer://x',
      holderDidUrl: 'did:web:example.com#key-1',
      bindingPolicy: 'prefer',
    })

    expect(getCredentialBindingResolver).toHaveBeenCalledWith({
      requestBatch: false,
      holderDidUrl: 'did:web:example.com#key-1',
      bindingPolicy: 'prefer',
    })
  })

  it('checks the holder DID against the offer before requesting a token', async () => {
    const { agentReq, holder } = createAgentReq()
    jest.mocked(assertOfferAcceptsHolderDid).mockRejectedValue(new Error('IecLdp: did:web not supported'))

    await expect(
      new HolderService().requestCredential(agentReq, {
        credentialOfferUri: 'openid-credential-offer://x',
        holderDidUrl: 'did:web:example.com#key-1',
      }),
    ).rejects.toThrow('IecLdp: did:web not supported')
    expect(assertOfferAcceptsHolderDid).toHaveBeenCalledWith('agentContext', expect.anything(), offeredIds, {
      holderDidUrl: 'did:web:example.com#key-1',
      bindingPolicy: 'require',
    })
    expect(holder.requestToken).not.toHaveBeenCalled()
  })

  it('does not check the offer without holderDidUrl', async () => {
    const { agentReq } = createAgentReq()

    await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'openid-credential-offer://x' })

    expect(assertOfferAcceptsHolderDid).not.toHaveBeenCalled()
  })

  it('forwards a nested new-key binding and the selected proof algorithm (P-FK-02, P-FK-05)', async () => {
    const { agentReq, holder } = createAgentReq()

    await new HolderService().requestCredential(agentReq, {
      credentialOfferUri: 'openid-credential-offer://x',
      binding: { mode: 'new-key', didMethod: 'did:jwk', signatureAlgorithm: 'RS256' },
    })

    expect(getCredentialBindingResolver).toHaveBeenCalledWith(
      expect.objectContaining({ didMethod: 'did:jwk', signatureAlgorithm: 'RS256', holderDidUrl: undefined }),
    )
    expect(assertOfferAcceptsNewKeyBinding).toHaveBeenCalledWith('agentContext', expect.anything(), offeredIds, {
      didMethod: 'did:jwk',
      signatureAlgorithm: 'RS256',
    })
    expect(assertOfferAcceptsHolderDid).not.toHaveBeenCalled()
    expect(holder.requestCredentials).toHaveBeenCalledWith(
      expect.objectContaining({ allowedProofOfPossessionSignatureAlgorithms: ['RS256'] }),
    )
  })

  it('does not restrict proof algorithms when no signature algorithm was selected', async () => {
    const { agentReq, holder } = createAgentReq()

    await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'openid-credential-offer://x' })

    expect(holder.requestCredentials).toHaveBeenCalledWith(
      expect.not.objectContaining({ allowedProofOfPossessionSignatureAlgorithms: expect.anything() }),
    )
  })

  it('forwards a nested existing-DID binding to the resolver and skips the W3C check with prefer (P-ED-02)', async () => {
    const { agentReq } = createAgentReq()
    const holderDidUrl = 'did:web:example.com#key-1'

    await new HolderService().requestCredential(agentReq, {
      credentialOfferUri: 'openid-credential-offer://x',
      binding: { mode: 'existing-did', holderDidUrl, policy: 'prefer' },
    })

    expect(getCredentialBindingResolver).toHaveBeenCalledWith(
      expect.objectContaining({ holderDidUrl, bindingPolicy: 'prefer' }),
    )
    expect(assertOfferAcceptsHolderDid).toHaveBeenCalledWith('agentContext', expect.anything(), offeredIds, {
      holderDidUrl,
      bindingPolicy: 'prefer',
    })
    expect(assertW3cCredentialsBoundToHolderDid).not.toHaveBeenCalled()
  })

  it('rejects conflicting binding selections before the token request (N-V-01, N-V-03)', async () => {
    const { agentReq, holder } = createAgentReq()

    await expect(
      new HolderService().requestCredential(agentReq, {
        credentialOfferUri: 'openid-credential-offer://x',
        binding: { mode: 'bogus' } as any,
      }),
    ).rejects.toThrow('INVALID_BINDING_MODE')
    await expect(
      new HolderService().requestCredential(agentReq, {
        credentialOfferUri: 'openid-credential-offer://x',
        holderDidUrl: 'did:web:one.example.com#key-1',
        binding: { mode: 'existing-did', holderDidUrl: 'did:web:two.example.com#key-1' },
      }),
    ).rejects.toThrow('CONFLICTING_HOLDER_DID_URL')
    expect(holder.requestToken).not.toHaveBeenCalled()
  })

  it('rejects an empty credentialsToRequest before the token request (N-V-14)', async () => {
    const { agentReq, holder } = createAgentReq()

    await expect(
      new HolderService().requestCredential(agentReq, {
        credentialOfferUri: 'openid-credential-offer://x',
        credentialsToRequest: [],
      }),
    ).rejects.toThrow('credentialsToRequest must not be empty')
    expect(holder.requestToken).not.toHaveBeenCalled()
  })

  it('rejects a binding the offer cannot accept before the token request (N-V-18)', async () => {
    const { agentReq, holder } = createAgentReq()
    jest.mocked(assertOfferAcceptsNewKeyBinding).mockImplementation(() => {
      throw new Error('IecMdoc: DID_BINDING_NOT_SUPPORTED_FOR_FORMAT')
    })

    await expect(
      new HolderService().requestCredential(agentReq, {
        credentialOfferUri: 'openid-credential-offer://x',
        binding: { mode: 'new-key', didMethod: 'did:jwk' },
      }),
    ).rejects.toThrow('DID_BINDING_NOT_SUPPORTED_FOR_FORMAT')
    expect(holder.requestToken).not.toHaveBeenCalled()
  })

  it('stores no credential when proof signing fails after key creation (N-R-03)', async () => {
    const { agentReq, holder } = createAgentReq()
    holder.requestCredentials.mockRejectedValue(new Error('node KMS sign failed'))

    await expect(
      new HolderService().requestCredential(agentReq, { credentialOfferUri: 'openid-credential-offer://x' }),
    ).rejects.toThrow('node KMS sign failed')
    expect(agentReq.agent.sdJwtVc.store).not.toHaveBeenCalled()
    expect(agentReq.agent.w3cCredentials.store).not.toHaveBeenCalled()
    expect(agentReq.agent.mdoc.store).not.toHaveBeenCalled()
  })

  it('checks that W3C credentials are bound to the holder DID before storing them, with require', async () => {
    const { agentReq, holder } = createAgentReq()
    const record = { type: 'W3cCredentialRecord' }
    holder.requestCredentials.mockResolvedValue({ credentials: [{ record }] })
    agentReq.agent.w3cCredentials = { store: jest.fn() }
    jest.mocked(assertW3cCredentialsBoundToHolderDid).mockImplementation(() => {
      throw new Error('not the holder DID')
    })

    await expect(
      new HolderService().requestCredential(agentReq, {
        credentialOfferUri: 'openid-credential-offer://x',
        holderDidUrl: 'did:web:example.com#key-1',
      }),
    ).rejects.toThrow('not the holder DID')
    expect(assertW3cCredentialsBoundToHolderDid).toHaveBeenCalledWith([record], 'did:web:example.com#key-1')
    expect(agentReq.agent.w3cCredentials.store).not.toHaveBeenCalled()
  })

  it('does not check the credential binding with prefer or without holderDidUrl', async () => {
    const { agentReq } = createAgentReq()

    await new HolderService().requestCredential(agentReq, {
      credentialOfferUri: 'openid-credential-offer://x',
      holderDidUrl: 'did:web:example.com#key-1',
      bindingPolicy: 'prefer',
    })
    await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'openid-credential-offer://x' })

    expect(assertW3cCredentialsBoundToHolderDid).not.toHaveBeenCalled()
  })

  describe('credential notifications', () => {
    // The mocked record class ignores constructor arguments, so set the fields the tests read
    const sdJwt = (id: string) =>
      Object.assign(new SdJwtVcRecord({ id, credentialInstances: [{ compactSdJwtVc: 'sd-jwt' }] }), { id })
    const accepted = { status: 'sent', event: 'credential_accepted' }
    const withCredentials = (...ids: string[]) =>
      createAgentReq({ credentials: ids.map((id) => ({ record: sdJwt(id), notificationId: `notif-${id}` })) })
    const sentNotifications = (holder: any) =>
      holder.sendNotification.mock.calls.map(([options]: any[]) => [options.notificationId, options.notificationEvent])
    const requestCredentials = async (agentReq: any, service = new HolderService()) =>
      (await service.requestCredential(agentReq, { credentialOfferUri: 'offer' })) as any[]
    // The service reads the timeout when it is created
    const serviceWithTimeout = (ms: number) => {
      process.env.OID4VCI_NOTIFICATION_TIMEOUT_MS = String(ms)
      try {
        return new HolderService()
      } finally {
        delete process.env.OID4VCI_NOTIFICATION_TIMEOUT_MS
      }
    }
    const expectRequestToFail = (agentReq: any, message: string) =>
      expect(new HolderService().requestCredential(agentReq, { credentialOfferUri: 'offer' })).rejects.toThrow(message)
    const events = (holder: any) =>
      holder.sendNotification.mock.calls.map(([options]: any[]) => options.notificationEvent)

    it('sends credential_accepted after storing a credential with notificationId', async () => {
      const record = sdJwt('cred-1')
      const { agentReq, holder } = createAgentReq({ credentials: [{ record, notificationId: 'notif-1' }] })

      const result = await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'offer' })

      expect(agentReq.agent.sdJwtVc.store).toHaveBeenCalledWith({ record })
      expect(holder.sendNotification).toHaveBeenCalledWith({
        metadata,
        accessToken: 'token',
        dpop: undefined,
        notificationId: 'notif-1',
        notificationEvent: 'credential_accepted',
      })
      expect(result).toEqual([{ ...record, notification: accepted }])
    })

    it('sends credential_failure and rejects when storing fails', async () => {
      const { agentReq, holder } = createAgentReq({
        credentials: [{ record: sdJwt('cred-2'), notificationId: 'notif-2' }],
      })
      agentReq.agent.sdJwtVc.store.mockRejectedValue(new Error('store failed'))

      await expectRequestToFail(agentReq, 'store failed')

      expect(holder.sendNotification).toHaveBeenCalledWith(
        expect.objectContaining({ notificationId: 'notif-2', notificationEvent: 'credential_failure' }),
      )
      expect(holder.sendNotification).not.toHaveBeenCalledWith(
        expect.objectContaining({ notificationEvent: 'credential_accepted' }),
      )
    })

    it('sends credential_failure and rejects for an unsupported record type', async () => {
      const { agentReq, holder } = createAgentReq({
        credentials: [{ record: { type: 'UnknownRecord' }, notificationId: 'notif-u' }],
      })

      await expectRequestToFail(agentReq, 'Unsupported credential record type: UnknownRecord')
      expect(events(holder)).toEqual(['credential_failure'])
    })

    it('stores the other credentials and reports each outcome when one of them fails', async () => {
      const { agentReq, holder } = withCredentials('ok', 'bad')
      agentReq.agent.sdJwtVc.store.mockImplementation(async ({ record }: any) => {
        if (record.id === 'bad') throw new Error('store failed')
        return record
      })

      await expectRequestToFail(agentReq, 'store failed')

      expect(agentReq.agent.sdJwtVc.store).toHaveBeenCalledTimes(2)
      expect(sentNotifications(holder)).toEqual([
        ['notif-ok', 'credential_accepted'],
        ['notif-bad', 'credential_failure'],
      ])
    })

    it('sends credential_failure for every credential that failed, when several fail together', async () => {
      const { agentReq, holder } = createAgentReq({
        credentials: [
          { record: { type: 'UnknownRecord' }, notificationId: 'notif-u1' },
          { record: { type: 'OtherRecord' }, notificationId: 'notif-u2' },
        ],
      })

      await expectRequestToFail(agentReq, 'Unsupported credential record type: UnknownRecord')

      expect(sentNotifications(holder)).toEqual([
        ['notif-u1', 'credential_failure'],
        ['notif-u2', 'credential_failure'],
      ])
    })

    it('fails promptly when a store fails while another one never settles', async () => {
      const { agentReq, holder } = withCredentials('bad', 'stuck')
      agentReq.agent.sdJwtVc.store.mockImplementation(({ record }: any) =>
        record.id === 'bad' ? Promise.reject(new Error('store failed')) : new Promise(() => undefined),
      )

      await expectRequestToFail(agentReq, 'store failed')

      // Only the credential known to have failed is reported; the one still being stored is not
      expect(sentNotifications(holder)).toEqual([['notif-bad', 'credential_failure']])
    })

    it('sends credential_failure for every credential when the holder DID binding check fails', async () => {
      const record = { type: 'W3cCredentialRecord' }
      const { agentReq, holder } = createAgentReq({
        credentials: [
          { record, notificationId: 'notif-w3c' },
          { record: sdJwt('cred'), notificationId: 'notif-sd' },
        ],
      })
      jest.mocked(assertW3cCredentialsBoundToHolderDid).mockImplementation(() => {
        throw new Error('not the holder DID')
      })

      await expect(
        new HolderService().requestCredential(agentReq, {
          credentialOfferUri: 'offer',
          holderDidUrl: 'did:web:example.com#key-1',
        }),
      ).rejects.toThrow('not the holder DID')

      expect(agentReq.agent.w3cCredentials.store).not.toHaveBeenCalled()
      expect(agentReq.agent.sdJwtVc.store).not.toHaveBeenCalled()
      expect(sentNotifications(holder)).toEqual([
        ['notif-w3c', 'credential_failure'],
        ['notif-sd', 'credential_failure'],
      ])
    })

    it('notifies only after every credential is stored', async () => {
      const { agentReq, holder } = withCredentials('a', 'b')

      await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'offer' })

      const lastStore = Math.max(...agentReq.agent.sdJwtVc.store.mock.invocationCallOrder)
      expect(Math.min(...holder.sendNotification.mock.invocationCallOrder)).toBeGreaterThan(lastStore)
    })

    it('sends the notifications one at a time', async () => {
      let inFlight = 0
      let maxInFlight = 0
      const { agentReq, holder } = withCredentials('a', 'b')
      holder.sendNotification.mockImplementation(async () => {
        maxInFlight = Math.max(maxInFlight, ++inFlight)
        await new Promise((resolve) => setTimeout(resolve, 5))
        inFlight--
      })

      await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'offer' })

      expect(holder.sendNotification).toHaveBeenCalledTimes(2)
      expect(maxInFlight).toBe(1)
    })

    it('uses the DPoP options returned with the credential response', async () => {
      const dpop = { alg: 'ES256', jwk: 'jwk', nonce: 'nonce-2' }
      const { agentReq, holder } = createAgentReq()
      holder.requestCredentials.mockResolvedValue({
        credentials: [{ record: sdJwt('a'), notificationId: 'notif-a' }],
        dpop,
      })

      await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'offer' })

      expect(holder.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ dpop }))
    })

    it('skips notifications when the issuer does not return a notificationId', async () => {
      const record = sdJwt('cred-3')
      const { agentReq, holder } = createAgentReq({ credentials: [{ record }] })

      const result = await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'offer' })

      expect(holder.sendNotification).not.toHaveBeenCalled()
      expect(result).toEqual([
        { ...record, notification: { status: 'skipped', reason: 'Credential response has no notification_id' } },
      ])
    })

    it('skips notifications when the issuer has no notification_endpoint', async () => {
      const { agentReq, holder } = createAgentReq({
        credentials: [{ record: sdJwt('cred'), notificationId: 'notif-1' }],
        credentialOffer: {
          metadata: { credentialIssuer: { credential_issuer: 'https://issuer.example.com' } },
          credentialOfferPayload: { credential_configuration_ids: offeredIds, grants: {} },
        },
      })

      const [credential] = await requestCredentials(agentReq)

      expect(holder.sendNotification).not.toHaveBeenCalled()
      expect(agentReq.agent.config.logger.warn).not.toHaveBeenCalled()
      expect(credential.notification).toEqual({
        status: 'skipped',
        reason: 'Issuer metadata has no notification_endpoint',
      })
    })

    it('sends nothing when sendNotification is false, also when storing fails', async () => {
      const { agentReq, holder } = createAgentReq({ credentials: [{ record: sdJwt('a'), notificationId: 'notif-a' }] })

      const [credential] = (await new HolderService().requestCredential(agentReq, {
        credentialOfferUri: 'offer',
        sendNotification: false,
      })) as any[]
      expect(credential.notification).toEqual({ status: 'skipped', reason: 'sendNotification is false' })

      agentReq.agent.sdJwtVc.store.mockRejectedValue(new Error('store failed'))
      await expect(
        new HolderService().requestCredential(agentReq, { credentialOfferUri: 'offer', sendNotification: false }),
      ).rejects.toThrow('store failed')

      expect(holder.sendNotification).not.toHaveBeenCalled()
    })

    it('does not fail issuance when the notification cannot be sent', async () => {
      const record = sdJwt('cred-4')
      const { agentReq, holder } = createAgentReq({ credentials: [{ record, notificationId: 'notif-3' }] })
      holder.sendNotification.mockRejectedValue(new Error('network error'))

      const result = await new HolderService().requestCredential(agentReq, { credentialOfferUri: 'offer' })

      expect(result).toEqual([
        { ...record, notification: { status: 'failed', event: 'credential_accepted', reason: 'network error' } },
      ])
      expect(agentReq.agent.config.logger.warn).toHaveBeenCalledWith(expect.stringContaining("'credential_accepted'"), {
        notificationId: 'notif-3',
        credentialIssuer: 'https://issuer.example.com',
      })
    })

    it("adds the issuer's HTTP status and error code to the failure reason", async () => {
      const { agentReq, holder } = createAgentReq({ credentials: [{ record: sdJwt('a'), notificationId: 'notif-a' }] })
      holder.sendNotification.mockRejectedValue(
        Object.assign(new Error("Error sending notification to 'https://issuer.example.com'"), {
          response: {
            response: { status: 400 },
            notificationErrorResponseResult: { success: true, data: { error: 'invalid_notification_id' } },
          },
        }),
      )

      const [credential] = await requestCredentials(agentReq)

      expect(credential.notification).toEqual({
        status: 'failed',
        event: 'credential_accepted',
        reason: "Error sending notification to 'https://issuer.example.com': HTTP 400 invalid_notification_id",
      })
    })

    it('sends no further notifications after one times out', async () => {
      const { agentReq, holder } = withCredentials('a', 'b')
      holder.sendNotification.mockReturnValue(new Promise(() => undefined))

      const result = await requestCredentials(agentReq, serviceWithTimeout(20))

      // The timed-out call may still reach the issuer, so a second call could overlap it
      expect(holder.sendNotification).toHaveBeenCalledTimes(1)
      expect(result.map((c) => c.notification)).toEqual([
        { status: 'failed', event: 'credential_accepted', reason: 'No answer from the issuer within 20 ms' },
        { status: 'skipped', reason: 'An earlier notification to this issuer timed out' },
      ])
    })

    it('keeps sending after a notification that failed without timing out', async () => {
      const { agentReq, holder } = withCredentials('a', 'b')
      holder.sendNotification.mockRejectedValueOnce(new Error('network error')).mockResolvedValueOnce(undefined)

      const result = await requestCredentials(agentReq)

      expect(holder.sendNotification).toHaveBeenCalledTimes(2)
      expect(result.map((c) => c.notification.status)).toEqual(['failed', 'sent'])
    })

    it('gives up on an issuer that does not answer the notification', async () => {
      const { agentReq, holder } = createAgentReq({
        credentials: [{ record: sdJwt('a'), notificationId: 'notif-a' }],
      })
      holder.sendNotification.mockReturnValue(new Promise(() => undefined))

      const [credential] = await requestCredentials(agentReq, serviceWithTimeout(20))

      expect(credential.notification).toEqual({
        status: 'failed',
        event: 'credential_accepted',
        reason: 'No answer from the issuer within 20 ms',
      })
    })
  })
})

describe('HolderService acceptPresentationRequest', () => {
  const pexCredential = (id: string) => ({
    claimFormat: ClaimFormat.SdJwtDc,
    credentialRecord: { id },
    disclosedPayload: { role: 'member' },
  })

  const presentationExchangeAgent = (credentialsForRequest: unknown, autoSelection: unknown) => {
    const holder = {
      resolveOpenId4VpAuthorizationRequest: jest.fn().mockResolvedValue({
        authorizationRequestPayload: { client_id: 'verifier' },
        presentationExchange: { credentialsForRequest },
      }),
      selectCredentialsForPresentationExchangeRequest: jest.fn().mockResolvedValue(autoSelection),
      acceptOpenId4VpAuthorizationRequest: jest.fn().mockResolvedValue({ status: 200 }),
    }
    return {
      holder,
      agentReq: { agent: { modules: { openid4vc: { holder } } } } as any,
      service: new HolderService(),
    }
  }

  it('uses the caller-selected credential instead of the automatic one', async () => {
    const auto = pexCredential('auto')
    const chosen = pexCredential('chosen')
    const autoSelection = { membership: [auto] }
    const { agentReq, holder, service } = presentationExchangeAgent(
      {
        requirements: [
          {
            submissionEntry: [{ inputDescriptorId: 'membership', verifiableCredentials: [auto, chosen] }],
          },
        ],
      },
      autoSelection,
    )

    await service.acceptPresentationRequest(agentReq, {
      proofRequestUri: 'openid4vp://request',
      options: { origin: 'https://verifier.example' },
      selectedCredentials: { membership: ['chosen'] },
    })

    const acceptOptions = holder.acceptOpenId4VpAuthorizationRequest.mock.calls[0][0]
    expect(acceptOptions.origin).toBe('https://verifier.example')
    expect(acceptOptions.presentationExchange.credentials.membership[0].credentialRecord.id).toBe('chosen')
  })

  it('keeps the automatic selection when the caller did not choose credentials', async () => {
    const autoSelection = { membership: [pexCredential('auto')] }
    const { agentReq, holder, service } = presentationExchangeAgent({ requirements: [] }, autoSelection)

    const result = await service.acceptPresentationRequest(agentReq, { proofRequestUri: 'openid4vp://request' })

    const acceptOptions = holder.acceptOpenId4VpAuthorizationRequest.mock.calls[0][0]
    expect(acceptOptions.presentationExchange.credentials).toBe(autoSelection)
    expect(result.body).toEqual({ status: 200 })
  })

  it('rejects a selected credential that the request did not offer', async () => {
    const { agentReq, holder, service } = presentationExchangeAgent(
      {
        requirements: [
          {
            submissionEntry: [{ inputDescriptorId: 'membership', verifiableCredentials: [pexCredential('auto')] }],
          },
        ],
      },
      { membership: [pexCredential('auto')] },
    )

    const request = service.acceptPresentationRequest(agentReq, {
      proofRequestUri: 'openid4vp://request',
      selectedCredentials: { membership: ['not-offered'] },
    })
    await expect(request).rejects.toBeInstanceOf(BadRequestError)
    await expect(request).rejects.toThrow('does not satisfy input descriptor "membership"')
    expect(holder.acceptOpenId4VpAuthorizationRequest).not.toHaveBeenCalled()
  })

  it('does not apply DCQL response restrictions to PEX selections', async () => {
    const first = pexCredential('first')
    const second = pexCredential('second')
    const { agentReq, holder, service } = presentationExchangeAgent(
      {
        requirements: [
          {
            needsCount: 1,
            submissionEntry: [{ inputDescriptorId: 'membership', verifiableCredentials: [first, second] }],
          },
        ],
      },
      { membership: [pexCredential('auto')] },
    )

    await service.acceptPresentationRequest(agentReq, {
      proofRequestUri: 'openid4vp://request',
      selectedCredentials: { membership: ['first', 'second'] },
    })

    const credentials = holder.acceptOpenId4VpAuthorizationRequest.mock.calls[0][0].presentationExchange.credentials
    expect(
      credentials.membership.map((credential: { credentialRecord: { id: string } }) => credential.credentialRecord.id),
    ).toEqual(['first', 'second'])
  })

  it('uses a caller-selected credential for a DCQL query', async () => {
    const dcqlCredential = (id: string) => ({
      record: { id, type: 'SdJwtVcRecord' },
      claims: { valid_claim_sets: [{ output: { role: 'member' }, disclosed_paths: [['role']] }] },
    })
    const auto = dcqlCredential('auto')
    const chosen = dcqlCredential('chosen')
    const autoSelection = {
      role: [
        {
          claimFormat: ClaimFormat.SdJwtDc,
          credentialRecord: { id: 'auto' },
          disclosedPayload: { role: 'member' },
        },
      ],
    }
    const holder = {
      resolveOpenId4VpAuthorizationRequest: jest.fn().mockResolvedValue({
        authorizationRequestPayload: { client_id: 'verifier' },
        dcql: {
          queryResult: {
            credential_matches: { role: { success: true, valid_credentials: [auto, chosen] } },
          },
        },
      }),
      selectCredentialsForDcqlRequest: jest.fn().mockResolvedValue(autoSelection),
      acceptOpenId4VpAuthorizationRequest: jest.fn().mockResolvedValue({ status: 200 }),
    }
    const agentReq: any = { agent: { modules: { openid4vc: { holder } } } }

    await new HolderService().acceptPresentationRequest(agentReq, {
      proofRequestUri: 'openid4vp://request',
      selectedCredentials: { role: ['chosen'] },
    })

    const acceptOptions = holder.acceptOpenId4VpAuthorizationRequest.mock.calls[0][0]
    expect(acceptOptions.dcql.credentials.role[0].credentialRecord.id).toBe('chosen')
    expect(acceptOptions.dcql.credentials.role[0].disclosedPayload).toEqual({ role: 'member' })
  })

  describe('verifier response and selection errors', () => {
    const dcqlAgent = (overrides: Record<string, unknown>, queryResult: unknown = { credential_matches: {} }) => {
      const holder = {
        resolveOpenId4VpAuthorizationRequest: jest.fn().mockResolvedValue({
          authorizationRequestPayload: { client_id: 'verifier' },
          dcql: { queryResult },
        }),
        selectCredentialsForDcqlRequest: jest.fn().mockResolvedValue({}),
        acceptOpenId4VpAuthorizationRequest: jest.fn().mockResolvedValue({ status: 200 }),
        ...overrides,
      }
      return { holder, agentReq: { agent: { modules: { openid4vc: { holder } } } } as any }
    }

    it("returns the verifier's response body as verifierResponse and keeps body", async () => {
      const { agentReq } = dcqlAgent({
        acceptOpenId4VpAuthorizationRequest: jest.fn().mockResolvedValue({
          presentationExchange: { submitted: true },
          serverResponse: { status: 400, body: { error: 'invalid_request', error_description: 'rejected' } },
        }),
      })

      const result = await new HolderService().acceptPresentationRequest(agentReq, {
        proofRequestUri: 'openid4vp://request',
      })

      expect(result.status).toBe(400)
      expect(result.verifierResponse).toEqual({ error: 'invalid_request', error_description: 'rejected' })
      expect(result.body).toEqual({ presentationExchange: { submitted: true } })
    })

    it('answers 400 when Credo cannot select credentials for the DCQL query', async () => {
      const { agentReq, holder } = dcqlAgent({
        selectCredentialsForDcqlRequest: jest.fn().mockRejectedValue(new DcqlError('Cannot select')),
      })

      await expect(
        new HolderService().acceptPresentationRequest(agentReq, { proofRequestUri: 'openid4vp://request' }),
      ).rejects.toThrow(BadRequestError)
      expect(holder.acceptOpenId4VpAuthorizationRequest).not.toHaveBeenCalled()
    })

    it('answers 400 when Credo finds no credentials for Presentation Exchange', async () => {
      const holder = {
        resolveOpenId4VpAuthorizationRequest: jest.fn().mockResolvedValue({
          authorizationRequestPayload: { client_id: 'verifier' },
          presentationExchange: { credentialsForRequest: { requirements: [] } },
        }),
        selectCredentialsForPresentationExchangeRequest: jest
          .fn()
          .mockRejectedValue(new Error('Could not find the required credentials for the presentation submission')),
        acceptOpenId4VpAuthorizationRequest: jest.fn(),
      }
      const agentReq: any = { agent: { modules: { openid4vc: { holder } } } }

      await expect(
        new HolderService().acceptPresentationRequest(agentReq, { proofRequestUri: 'openid4vp://request' }),
      ).rejects.toThrow(BadRequestError)
    })

    it('does not turn other selection errors into 400', async () => {
      const { agentReq } = dcqlAgent({
        selectCredentialsForDcqlRequest: jest.fn().mockRejectedValue(new Error('storage unavailable')),
      })

      await expect(
        new HolderService().acceptPresentationRequest(agentReq, { proofRequestUri: 'openid4vp://request' }),
      ).rejects.not.toThrow(BadRequestError)
    })

    it('selects only the chosen queries automatically when the request has credential sets', async () => {
      const queryResult = {
        credential_sets: [{ required: true, options: [['pid'], ['passport']] }],
        credential_matches: {
          pid: { success: true, valid_credentials: [{ record: { id: 'pid-1' } }] },
          passport: {
            success: true,
            valid_credentials: [
              {
                record: { id: 'passport-1', type: 'SdJwtVcRecord' },
                claims: { valid_claim_sets: [{ output: { role: 'member' } }] },
              },
            ],
          },
        },
      }
      const { agentReq, holder } = dcqlAgent({}, queryResult)
      holder.selectCredentialsForDcqlRequest.mockResolvedValue({})

      await new HolderService().acceptPresentationRequest(agentReq, {
        proofRequestUri: 'openid4vp://request',
        selectedCredentials: { passport: ['passport-1'] },
      })

      const passed = holder.selectCredentialsForDcqlRequest.mock.calls[0][0]
      expect(passed.credential_matches.pid.valid_credentials).toEqual([])
      expect(passed.credential_matches.passport.valid_credentials).toHaveLength(1)
    })
  })
})

describe('HolderService VCDM 2.0 ldp_vc records', () => {
  const v2Record = (types: string[]) =>
    new GenericRecord({
      id: `id-${types.join('-')}`,
      content: { format: 'ldp_vc', vcdm: '2.0', credentials: [] },
      tags: { ldpVcV2: 'true', types },
    } as any)

  it('lists them with the W3C credentials and filters them by type', async () => {
    const agentReq: any = {
      agent: {
        dependencyManager: { resolve: jest.fn().mockReturnValue({ findByQuery: jest.fn().mockResolvedValue([]) }) },
        genericRecords: {
          findAllByQuery: jest
            .fn()
            .mockResolvedValue([
              v2Record(['VerifiableCredential', 'Degree']),
              v2Record(['VerifiableCredential', 'ID']),
            ]),
        },
      },
    }

    const all: any = await new HolderService().getW3cCredentials(agentReq, { page: 1, pageSize: 10 })
    expect(agentReq.agent.genericRecords.findAllByQuery).toHaveBeenCalledWith({ ldpVcV2: 'true' })
    expect(all.data).toHaveLength(2)

    const degrees: any = await new HolderService().getW3cCredentials(agentReq, {
      types: 'Degree',
      page: 1,
      pageSize: 10,
    })
    expect(degrees.data).toHaveLength(1)

    const byCredentialType: any = await new HolderService().getW3cCredentials(agentReq, {
      credentialType: 'student',
      page: 1,
      pageSize: 10,
    })
    expect(byCredentialType.data).toHaveLength(0)
  })

  it('lists VCDM 2.0 records stored by Credo, filtered by type, but not for a credentialType filter', async () => {
    const v2 = { id: 'v2', getTags: () => ({ types: ['VerifiableCredential', 'Degree'] }) }
    const findByQuery = jest.fn().mockResolvedValue([])
    const resolve = resolveRepositories(findByQuery, [v2])
    const agentReq: any = {
      agent: { dependencyManager: { resolve }, genericRecords: { findAllByQuery: jest.fn().mockResolvedValue([]) } },
    }

    const degrees: any = await new HolderService().getW3cCredentials(agentReq, {
      types: 'Degree',
      page: 1,
      pageSize: 10,
    })
    expect(degrees.data).toHaveLength(1)
    const v2Repository: any = resolve.mock.results.find((result: any) => result.value.findById)?.value
    expect(v2Repository.findByQuery).toHaveBeenCalledWith(undefined, { types: 'Degree' })

    const byCredentialType: any = await new HolderService().getW3cCredentials(agentReq, {
      credentialType: 'student',
      page: 1,
      pageSize: 10,
    })
    expect(byCredentialType.data).toHaveLength(0)
  })

  it('deletes a stored VCDM 2.0 credential through the generic records API', async () => {
    const { agentReq } = (() => {
      const agentReq: any = {
        agent: {
          dependencyManager: { resolve: jest.fn() },
          genericRecords: {
            findById: jest.fn().mockResolvedValue(v2Record(['VerifiableCredential'])),
            deleteById: jest.fn().mockResolvedValue(undefined),
          },
        },
      }
      return { agentReq }
    })()

    await new HolderService().deleteCredential(agentReq, { credentialId: 'abc', credentialType: 'w3c-vc' as any })

    expect(agentReq.agent.genericRecords.deleteById).toHaveBeenCalledWith('abc')
    expect(agentReq.agent.dependencyManager.resolve).not.toHaveBeenCalled()
  })

  it.each(['w3c-vc', 'sd-jwt-vc', 'mso_mdoc'])('answers 404 when a %s credential does not exist', async (type) => {
    const { RecordNotFoundError } = jest.requireMock('@credo-ts/core')
    const notFound = jest.fn().mockRejectedValue(new RecordNotFoundError('record not found'))
    const agentReq: any = {
      agent: {
        dependencyManager: {
          resolve: jest.fn(() => ({
            findById: jest.fn().mockResolvedValue(null),
            removeCredentialRecord: notFound,
          })),
        },
        genericRecords: { findById: jest.fn().mockResolvedValue(null) },
        sdJwtVc: { getById: notFound },
        mdoc: { getById: notFound },
      },
    }

    await expect(
      new HolderService().deleteCredential(agentReq, { credentialId: 'abc', credentialType: type as any }),
    ).rejects.toMatchObject({ statusCode: 404, message: 'Credential with id abc not found' })
  })
})
