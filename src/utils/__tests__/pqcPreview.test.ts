import { generateKeyPairSync, sign } from 'node:crypto'

import { akpPublicJwkFromEncodedKey, isAkpJwk, mlDsaPrivateJwkFromSeed, toAkpPublicJwk, verifyMlDsa } from '../kms/akp'
import {
  isMlDsaAlgorithm,
  isNodeMlDsaAvailable,
  isPqcPreviewEnabled,
  mlDsaAlgorithmForKeyType,
  PQC_PREVIEW_ENV,
} from '../pqcPreview'

const describeIfMlDsa = isNodeMlDsaAvailable() ? describe : describe.skip

describe('PQC preview flag', () => {
  const original = process.env[PQC_PREVIEW_ENV]
  afterEach(() => {
    if (original === undefined) delete process.env[PQC_PREVIEW_ENV]
    else process.env[PQC_PREVIEW_ENV] = original
  })

  it('is off unless explicitly enabled', () => {
    delete process.env[PQC_PREVIEW_ENV]
    expect(isPqcPreviewEnabled()).toBe(false)
    for (const value of ['', 'false', '0', 'no', 'enabled?']) {
      process.env[PQC_PREVIEW_ENV] = value
      expect(isPqcPreviewEnabled()).toBe(false)
    }
  })

  it('accepts the usual truthy values', () => {
    for (const value of ['true', 'TRUE', '1', 'yes', ' on ']) {
      process.env[PQC_PREVIEW_ENV] = value
      expect(isPqcPreviewEnabled()).toBe(true)
    }
  })

  it('maps REST key types to ML-DSA algorithms', () => {
    expect(mlDsaAlgorithmForKeyType('ml-dsa-44')).toBe('ML-DSA-44')
    expect(mlDsaAlgorithmForKeyType('ml-dsa-87')).toBe('ML-DSA-87')
    expect(mlDsaAlgorithmForKeyType('ed25519')).toBeUndefined()
    expect(mlDsaAlgorithmForKeyType(undefined)).toBeUndefined()
    expect(isMlDsaAlgorithm('ML-DSA-65')).toBe(true)
    expect(isMlDsaAlgorithm('ES256')).toBe(false)
  })
})

describeIfMlDsa('AKP (ML-DSA) key helpers', () => {
  const seed = new Uint8Array(32).fill(7)

  it('derives the same key pair from the same seed', () => {
    const first = mlDsaPrivateJwkFromSeed('ML-DSA-65', seed)
    const second = mlDsaPrivateJwkFromSeed('ML-DSA-65', seed)
    expect(first.pub).toEqual(second.pub)
    expect(Buffer.from(first.pub, 'base64url')).toHaveLength(1952)
    expect(Buffer.from(first.priv, 'base64url')).toEqual(Buffer.from(seed))
  })

  it('refuses a seed of the wrong length', () => {
    expect(() => mlDsaPrivateJwkFromSeed('ML-DSA-44', new Uint8Array(31))).toThrow('exactly 32 bytes')
  })

  it('verifies a signature made by node:crypto and rejects a tampered one', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ml-dsa-44' as never) as unknown as {
      privateKey: import('node:crypto').KeyObject
      publicKey: import('node:crypto').KeyObject
    }
    const jwk = toAkpPublicJwk(publicKey.export({ format: 'jwk' }) as never)
    expect(isAkpJwk(jwk)).toBe(true)
    const data = Buffer.from('post-quantum preview')
    const signature = sign(null, data, privateKey)
    expect(verifyMlDsa(jwk, data, signature)).toBe(true)
    expect(verifyMlDsa(jwk, Buffer.from('tampered'), signature)).toBe(false)
  })

  it('reads a public key exported as PEM or DER SPKI (OpenBao Transit)', () => {
    const { publicKey } = generateKeyPairSync('ml-dsa-87' as never) as unknown as {
      publicKey: import('node:crypto').KeyObject
    }
    const expected = (publicKey.export({ format: 'jwk' }) as { pub: string }).pub
    const pem = publicKey.export({ format: 'pem', type: 'spki' }) as string
    const der = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64')
    expect(akpPublicJwkFromEncodedKey('ML-DSA-87', pem).pub).toBe(expected)
    expect(akpPublicJwkFromEncodedKey('ML-DSA-87', der).pub).toBe(expected)
  })
})
