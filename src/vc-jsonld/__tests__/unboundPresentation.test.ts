jest.mock('@credo-ts/core', () => {
  class DcqlService {}
  Object.assign(DcqlService.prototype, {
    createPresentation: jest.fn(async (_context: unknown, options: any) => {
      const ids = Object.keys(options.credentialQueryToCredential)
      return {
        dcqlPresentation: Object.fromEntries(ids.map((id) => [id, ['credo']])),
        encodedDcqlPresentation: Object.fromEntries(ids.map((id) => [id, ['credo']])),
      }
    }),
    getPresentationFrame: () => ({ given_name: true }),
  })
  return { DcqlService, DcqlError: class DcqlError extends Error {} }
})

import type { Mock } from 'bun:test'

import { DcqlService } from '@credo-ts/core'

import { installUnboundPresentations } from '../unboundPresentation'

const credoCreatePresentation = (DcqlService.prototype as any).createPresentation as Mock<any>
installUnboundPresentations()

const present = jest.fn(async () => 'jwt~disclosure~')
const service: any = new (DcqlService as any)()
service.getSdJwtVcApi = () => ({ present, fromCompact: (compact: string) => ({ compact }) })

const sdJwt = (holder?: object, extra = {}) => ({
  claimFormat: 'dc+sd-jwt',
  credentialRecord: { encoded: 'jwt~disclosure~other~', firstCredential: { holder } },
  ...extra,
})
const ldp = (credentialSubjectIds: string[]) => ({
  claimFormat: 'ldp_vc',
  credentialRecord: { firstCredential: { credentialSubjectIds, jsonCredential: { proof: 'v1' } } },
})
const jwtVc = (credentialSubjectIds: string[]) => ({
  claimFormat: 'jwt_vc',
  credentialRecord: { firstCredential: { credentialSubjectIds, serializedJwt: 'a.b.c' } },
})
const create = (credentialQueryToCredential: object) =>
  service.createPresentation({}, { credentialQueryToCredential, challenge: 'nonce', domain: 'verifier' })

beforeEach(() => jest.clearAllMocks())

describe('installUnboundPresentations', () => {
  it('leaves credentials with holder binding to Credo', async () => {
    const credentials = { a: [sdJwt({ method: 'did' })], b: [ldp(['did:key:holder'])] }
    await create(credentials)

    expect(credoCreatePresentation).toHaveBeenCalledTimes(1)
    expect(credoCreatePresentation.mock.calls[0][1].credentialQueryToCredential).toBe(credentials)
    expect(present).not.toHaveBeenCalled()
  })

  it('returns an SD-JWT VC without cnf without a KB-JWT', async () => {
    const { encodedDcqlPresentation } = await create({ a: [sdJwt()] })

    expect(present).toHaveBeenCalledWith({
      sdJwtVc: 'jwt~disclosure~other~',
      presentationFrame: { given_name: true },
    })
    expect(encodedDcqlPresentation).toEqual({ a: ['jwt~disclosure~'] })
    expect(credoCreatePresentation).not.toHaveBeenCalled()
  })

  it('combines credentials with and without holder binding in one response', async () => {
    const { encodedDcqlPresentation } = await create({ a: [ldp(['did:key:holder'])], b: [ldp([])] })

    expect(Object.keys(credoCreatePresentation.mock.calls[0][1].credentialQueryToCredential)).toEqual(['a'])
    expect(encodedDcqlPresentation).toEqual({ a: ['credo'], b: [{ proof: 'v1' }] })
  })

  it('returns a JWT credential without a subject id as it is, and leaves one with a subject id to Credo', async () => {
    const { encodedDcqlPresentation } = await create({ a: [jwtVc(['did:key:holder'])], b: [jwtVc([])] })

    expect(Object.keys(credoCreatePresentation.mock.calls[0][1].credentialQueryToCredential)).toEqual(['a'])
    expect(encodedDcqlPresentation).toEqual({ a: ['credo'], b: ['a.b.c'] })
  })

  it('refuses to confirm transaction data without a holder key', async () => {
    await expect(create({ a: [sdJwt(undefined, { additionalPayload: { hash: 'x' } })] })).rejects.toThrow(
      /no holder key/,
    )
    expect(present).not.toHaveBeenCalled()
  })
})
