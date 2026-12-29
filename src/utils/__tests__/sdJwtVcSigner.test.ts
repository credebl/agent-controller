import { beforeEach, describe, expect, it, jest } from 'bun:test'

import { BadRequestError } from '../../errors/errors'
import { signSdJwtVcCredential } from '../sdJwtVcSigner'

const verificationMethod = 'did:web:issuer.example.com#key-1'
const payload = { vct: 'DTD-Invoice-1.0.0', invoiceNumber: 'INV-1' }
const nested = { ...payload, buyer: { name: 'Acme' }, lines: [{ hsn: '1001' }, { hsn: '1002' }] }
const sign = jest.fn()
const run = (input: any) => signSdJwtVcCredential({} as any, { sign } as any, input)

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

  it.each([
    ['frames per array element', { lines: [{ _sd: ['hsn'] }, { _sd: ['hsn'] }] }],
    ['a frame for one array index', { lines: { 1: { _sd: ['hsn'] } } }],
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
