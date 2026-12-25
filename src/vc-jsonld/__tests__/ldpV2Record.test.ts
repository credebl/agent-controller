jest.mock('@credo-ts/core', () => ({
  asArray: (value: unknown) => (value === undefined ? [] : Array.isArray(value) ? value : [value]),
}))

import { getVcdm2SubjectIds, hasDataIntegrityProof, isVcdm2JsonLdCredential } from '../ldpV2Record'

describe('isVcdm2JsonLdCredential', () => {
  it('is true when the VCDM 2.0 context comes first', () => {
    expect(isVcdm2JsonLdCredential({ '@context': ['https://www.w3.org/ns/credentials/v2', { '@vocab': 'x' }] })).toBe(
      true,
    )
    expect(isVcdm2JsonLdCredential({ '@context': 'https://www.w3.org/ns/credentials/v2' })).toBe(true)
  })

  it('is false for VCDM 1.1 credentials and non-objects', () => {
    expect(isVcdm2JsonLdCredential({ '@context': ['https://www.w3.org/2018/credentials/v1'] })).toBe(false)
    expect(
      isVcdm2JsonLdCredential({ '@context': ['https://example.org', 'https://www.w3.org/ns/credentials/v2'] }),
    ).toBe(false)
    expect(isVcdm2JsonLdCredential('{"@context":[]}')).toBe(false)
    expect(isVcdm2JsonLdCredential(undefined)).toBe(false)
  })
})

describe('getVcdm2SubjectIds', () => {
  it('reads the subject ids of every credential', () => {
    expect(
      getVcdm2SubjectIds([
        { credentialSubject: [{ id: 'did:a' }, { id: 'did:b' }] },
        { credentialSubject: { id: 'x' } },
      ]),
    ).toEqual([['did:a', 'did:b'], ['x']])
  })

  it('returns no ids when there is none', () => {
    expect(getVcdm2SubjectIds([{ credentialSubject: {} }])).toEqual([[]])
    expect(getVcdm2SubjectIds(undefined)).toEqual([])
  })
})

describe('hasDataIntegrityProof', () => {
  it('is true when every proof is a DataIntegrityProof', () => {
    expect(hasDataIntegrityProof({ proof: { type: 'DataIntegrityProof', cryptosuite: 'eddsa-jcs-2022' } })).toBe(true)
    expect(hasDataIntegrityProof({ proof: [{ type: 'DataIntegrityProof' }, { type: 'DataIntegrityProof' }] })).toBe(
      true,
    )
  })

  it('is false for legacy signature suites, mixed or missing proofs, and non-objects', () => {
    expect(hasDataIntegrityProof({ proof: { type: 'Ed25519Signature2018' } })).toBe(false)
    expect(hasDataIntegrityProof({ proof: { type: 'Ed25519Signature2020' } })).toBe(false)
    expect(hasDataIntegrityProof({ proof: [{ type: 'DataIntegrityProof' }, { type: 'Ed25519Signature2018' }] })).toBe(
      false,
    )
    expect(hasDataIntegrityProof({ proof: [{ type: 'DataIntegrityProof' }, { type: 'Ed25519Signature2020' }] })).toBe(
      false,
    )
    expect(hasDataIntegrityProof({})).toBe(false)
    expect(hasDataIntegrityProof(undefined)).toBe(false)
    expect(hasDataIntegrityProof('x')).toBe(false)
  })
})
