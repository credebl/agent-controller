import 'reflect-metadata'
import { X509CertificateGenerator } from '@peculiar/x509'
import { beforeEach, describe, expect, it, jest } from 'bun:test'
import { webcrypto } from 'node:crypto'

import { BadRequestError } from '../../errors/errors'
import { signSdJwtVcCredential } from '../sdJwtVcSigner'

const verificationMethod = 'did:web:issuer.example.com#key-1'
const payload = { vct: 'DTD-Invoice-1.0.0', invoiceNumber: 'INV-1' }
const nested = { ...payload, buyer: { name: 'Acme' }, lines: [{ hsn: '1001' }, { hsn: '1002' }] }
const sign = jest.fn()
const didDocument = {
  dereferenceKey: (didUrl: string) => {
    if (!didUrl.endsWith('#key-1')) throw new Error(`Unable to locate ${didUrl}`)
  },
}
const dids = {
  resolveCreatedDidDocumentWithKeys: async () => ({ didDocument }),
  resolveDidDocument: async (didUrl: string) => {
    if (didUrl.startsWith('did:web:unreachable')) throw new Error('Unable to resolve')
    return didDocument
  },
}
const run = (input: any, agentContext: any = {}) =>
  signSdJwtVcCredential(agentContext, { sdJwtVc: { sign }, dids } as any, input)

describe('signSdJwtVcCredential', () => {
  beforeEach(() => {
    sign.mockReset()
    sign.mockResolvedValue({ compact: 'jwt~disclosure~' })
  })

  it('signs with the given key and returns only the compact credential', async () => {
    const disclosureFrame = { _sd: ['invoiceNumber'] }
    await expect(run({ verificationMethod, payload, disclosureFrame })).resolves.toEqual({
      credential: 'jwt~disclosure~',
    })
    expect(sign).toHaveBeenCalledWith({
      issuer: { method: 'did', didUrl: verificationMethod },
      holder: undefined,
      payload,
      disclosureFrame,
    })
  })

  it('binds the credential to the holder key', async () => {
    const holder = { method: 'did', didUrl: 'did:web:holder.example.com#key-1' }
    await run({ verificationMethod, payload, holder })
    expect(sign).toHaveBeenCalledWith(expect.objectContaining({ holder }))
  })

  it('adds the stored certificate chain when it signs with a did:x509', async () => {
    const keys = (await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    const certificate = await X509CertificateGenerator.createSelfSigned(
      { name: 'CN=issuer', keys, signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' } },
      webcrypto as Crypto,
    )
    const der = Buffer.from(certificate.rawData)
    const record = { metadata: { get: () => ({ chain: der.toString('base64url') }) } }
    const didUrl = 'did:x509:0:sha256:abc::subject:CN:issuer#key-1'

    await run({ verificationMethod: didUrl, payload }, { resolve: () => ({ findCreatedDid: async () => record }) })
    const { issuer } = sign.mock.calls[0][0]
    expect(issuer).toMatchObject({ method: 'did', didUrl })
    expect(issuer.x5c.map((item: any) => item.toString('base64'))).toEqual([der.toString('base64')])
  })

  it.each([
    ['frames per array element', { lines: [{ _sd: ['hsn'] }, { _sd: ['hsn'] }] }],
    ['a frame for one array index', { lines: { 1: { _sd: ['hsn'] } } }],
    ['the iat that Credo adds', { _sd: ['iat'] }],
    ['whole array elements', { lines: { _sd: [0, 1] } }],
    ['a hidden object with hidden claims and decoys', { _sd: ['buyer'], buyer: { _sd: ['name'], _sd_decoy: 5 } }],
  ])('accepts %s', async (_name, disclosureFrame) => {
    await run({ verificationMethod, payload: nested, disclosureFrame })
    expect(sign).toHaveBeenCalledWith(expect.objectContaining({ disclosureFrame }))
  })

  it.each([
    ['a missing verification method', { payload }],
    ['a DID without a key', { verificationMethod: 'did:web:issuer.example.com', payload }],
    ['a missing payload', { verificationMethod }],
    ['a missing vct', { verificationMethod, payload: { invoiceNumber: 'INV-1' } }],
    ['an issuer other than the signing DID', { verificationMethod, payload: { ...payload, iss: 'did:web:other.com' } }],
    ['a cnf claim', { verificationMethod, payload: { ...payload, cnf: { kid: 'x' } } }],
    ['a date string as expiry', { verificationMethod, payload: { ...payload, exp: '2027-01-01' } }],
    ['an expiry before the start', { verificationMethod, payload: { ...payload, nbf: 20, exp: 10 } }],
    ['a malformed disclosure frame', { verificationMethod, payload, disclosureFrame: { _sd: 'invoiceNumber' } }],
    [
      'a frame that hides the status list',
      {
        verificationMethod,
        payload: { ...payload, status: { status_list: { uri: 'https://status.example.com/1', idx: 1 } } },
        disclosureFrame: { status: { _sd: ['status_list'] } },
      },
    ],
    [
      'a hidden claim with an inherited name',
      { verificationMethod, payload: { ...payload, toString: 'A' }, disclosureFrame: { _sd: ['toString'] } },
    ],
    ['a claim named _sd', { verificationMethod, payload: { ...payload, buyer: { _sd: ['x'] } } }],
    ['a claim named ...', { verificationMethod, payload: { ...payload, lines: [{ '...': 'x' }] } }],
    ['a signing DID with a path', { verificationMethod: 'did:web:issuer.example.com/path#key-1', payload }],
    ['an unknown signing key', { verificationMethod: 'did:web:issuer.example.com#key-2', payload }],
    [
      'an unknown holder key',
      { verificationMethod, payload, holder: { method: 'did', didUrl: 'did:web:h.com#key-2' } },
    ],
    [
      'a holder DID that cannot be resolved',
      { verificationMethod, payload, holder: { method: 'did', didUrl: 'did:web:unreachable.com#key-1' } },
    ],
    ['a hidden vct', { verificationMethod, payload, disclosureFrame: { _sd: ['vct'] } }],
    [
      'a nested frame with a malformed _sd',
      { verificationMethod, payload: nested, disclosureFrame: { buyer: { _sd: 1 } } },
    ],
    ['a nested frame that is not an object', { verificationMethod, payload: nested, disclosureFrame: { buyer: true } }],
    ['a frame on a plain value', { verificationMethod, payload, disclosureFrame: { invoiceNumber: { _sd: [] } } }],
    ['a frame for a claim that is not there', { verificationMethod, payload, disclosureFrame: { buyr: { _sd: [] } } }],
    [
      'a misspelt claim, which would stay visible',
      { verificationMethod, payload, disclosureFrame: { _sd: ['invoice'] } },
    ],
    ['an array index out of range', { verificationMethod, payload: nested, disclosureFrame: { lines: { _sd: [2] } } }],
    ['a negative decoy count', { verificationMethod, payload, disclosureFrame: { _sd_decoy: -1 } }],
    ['a huge decoy count', { verificationMethod, payload, disclosureFrame: { _sd_decoy: 1e9 } }],
    [
      'too many decoys over several frames',
      { verificationMethod, payload: nested, disclosureFrame: { _sd_decoy: 60, buyer: { _sd_decoy: 60 } } },
    ],
    ['a holder without a key', { verificationMethod, payload, holder: { method: 'did', didUrl: 'did:web:h.com' } }],
  ])('refuses %s', async (_name, input) => {
    await expect(run(input)).rejects.toBeInstanceOf(BadRequestError)
    expect(sign).not.toHaveBeenCalled()
  })
})
