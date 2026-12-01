import { createVcdm2CredentialRecord, Vcdm2CredentialRecord } from '../vcdm2CredentialRecord'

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
  class CredoError extends Error {}
  return {
    W3cV2CredentialRecord,
    CredoError,
    ClaimFormat: { LdpVc: 'ldp_vc' },
    asArray: (value: unknown) => (value === undefined ? [] : Array.isArray(value) ? value : [value]),
  }
})

const credential = {
  '@context': ['https://www.w3.org/ns/credentials/v2', 'https://w3id.org/security/suites/ed25519-2018/v1'],
  id: 'urn:uuid:1234',
  type: ['VerifiableCredential', 'urn:example:ldp-vc-degree'],
  issuer: { id: 'did:key:issuer' },
  credentialSubject: [{ id: 'did:key:holder' }, { degree: 'BSc' }],
  credentialSchema: [{ id: 'urn:uuid:schema' }],
  validFrom: '2026-11-30T11:09:24.355Z',
  proof: { type: 'Ed25519Signature2018', jws: 'header..signature' },
}

describe('Vcdm2CredentialRecord', () => {
  const record = createVcdm2CredentialRecord([credential])

  it('decodes legacy Ed25519Signature2018 VCDM credentials', () => {
    expect(record).toBeInstanceOf(Vcdm2CredentialRecord)
    expect(record.firstCredential).toMatchObject({
      claimFormat: 'ldp_vc',
      securedCredential: credential,
      resolvedCredential: {
        issuerId: 'did:key:issuer',
        credentialSubjectIds: ['did:key:holder'],
        credentialSchemaIds: ['urn:uuid:schema'],
        contexts: ['https://www.w3.org/ns/credentials/v2', 'https://w3id.org/security/suites/ed25519-2018/v1'],
        givenId: 'urn:uuid:1234',
        types: ['VerifiableCredential', 'urn:example:ldp-vc-degree'],
      },
    })
  })

  it('derives storage tags without using Credo V2 decoding', () => {
    expect(record.getTags()).toMatchObject({
      issuerId: 'did:key:issuer',
      subjectIds: ['did:key:holder'],
      schemaIds: ['urn:uuid:schema'],
      contexts: ['https://www.w3.org/ns/credentials/v2', 'https://w3id.org/security/suites/ed25519-2018/v1'],
      givenId: 'urn:uuid:1234',
      claimFormat: 'ldp_vc',
      types: ['VerifiableCredential', 'urn:example:ldp-vc-degree'],
      multiInstanceState: 'SingleInstanceUnused',
    })
  })

  it('rejects an empty credential list', () => {
    expect(() => createVcdm2CredentialRecord([])).toThrow('Credential response did not include any credentials')
  })
})
