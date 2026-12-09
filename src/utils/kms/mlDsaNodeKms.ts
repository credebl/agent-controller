import type { AgentContext } from '@credo-ts/core'
import type { NodeKeyManagementStorage } from '@credo-ts/node'
import type { KeyObject, webcrypto } from 'node:crypto'

import { Kms } from '@credo-ts/core'
import { NodeKeyManagementService } from '@credo-ts/node'
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'

// `@types/node` 24+ only exposes JsonWebKey under the webcrypto namespace.
type JsonWebKey = webcrypto.JsonWebKey & Record<string, unknown>

/**
 * PILOT / SPIKE: ML-DSA (FIPS 204) signatures through the Node KMS backend.
 *
 * Credo 0.7.4 has no post-quantum support. This relies on the `@credo-ts/core` patch in `patches/`, which backports
 * JWK kty `AKP` and the `ML-DSA-44/65/87` JWA algorithms (RFC 9964) from credo-ts PR #3349. Upstream routes ML-DSA
 * through Askar only and makes the Node KMS reject `AKP` keys; here Node 24.7+ (OpenSSL 3.5+) does the signing.
 *
 * Signatures are pure ML-DSA with an empty context, as RFC 9964 requires for JOSE. Private keys are stored as AKP JWKs
 * holding the 32 byte seed in `priv`, the same storage the Node KMS uses for RSA keys.
 */
export const ML_DSA_ALGORITHMS = ['ML-DSA-44', 'ML-DSA-65', 'ML-DSA-87'] as const
export type MlDsaAlgorithm = (typeof ML_DSA_ALGORITHMS)[number]

export interface AkpPublicJwk {
  kty: 'AKP'
  alg: MlDsaAlgorithm
  pub: string
  kid?: string
}

export interface AkpPrivateJwk extends AkpPublicJwk {
  priv: string
}

export function isMlDsaAlgorithm(alg: unknown): alg is MlDsaAlgorithm {
  return typeof alg === 'string' && (ML_DSA_ALGORITHMS as readonly string[]).includes(alg)
}

// `@types/node` 20 does not know the ML-DSA key types that Node 24.7+ supports at runtime.
const generateMlDsaKeyPair = generateKeyPairSync as unknown as (type: string) => {
  privateKey: KeyObject
  publicKey: KeyObject
}

function isAkpJwk(jwk: unknown): jwk is AkpPublicJwk {
  return typeof jwk === 'object' && jwk !== null && (jwk as { kty?: unknown }).kty === 'AKP'
}

/** Whether this Node runtime can create ML-DSA keys (Node 24.7+ built against OpenSSL 3.5+). */
export function isNodeMlDsaAvailable(): boolean {
  try {
    generateMlDsaKeyPair('ml-dsa-44')
    return true
  } catch {
    return false
  }
}

function toPublicJwk(jwk: AkpPublicJwk): AkpPublicJwk {
  return { kty: 'AKP', alg: jwk.alg, pub: jwk.pub, ...(jwk.kid ? { kid: jwk.kid } : {}) }
}

function privateKeyObject(jwk: AkpPrivateJwk): KeyObject {
  return createPrivateKey({ key: jwk as unknown as JsonWebKey, format: 'jwk' })
}

function publicKeyObject(jwk: AkpPublicJwk): KeyObject {
  return createPublicKey({ key: toPublicJwk(jwk) as unknown as JsonWebKey, format: 'jwk' })
}

/**
 * Node KMS backend with ML-DSA added. Every non ML-DSA operation is handled by Credo's `NodeKeyManagementService`.
 */
export class MlDsaNodeKeyManagementService extends NodeKeyManagementService {
  private readonly mlDsaStorage: NodeKeyManagementStorage
  private readonly mlDsaAvailable = isNodeMlDsaAvailable()

  public constructor(storage: NodeKeyManagementStorage) {
    super(storage)
    this.mlDsaStorage = storage
  }

  public override isOperationSupported(agentContext: AgentContext, operation: Kms.KmsOperation): boolean {
    const op = operation as { operation: string; type?: unknown; privateJwk?: unknown; algorithm?: unknown }
    if (op.operation === 'createKey' && isAkpJwk(op.type)) return this.mlDsaAvailable && isMlDsaAlgorithm(op.type.alg)
    if (op.operation === 'importKey' && isAkpJwk(op.privateJwk)) {
      return this.mlDsaAvailable && isMlDsaAlgorithm(op.privateJwk.alg)
    }
    if ((op.operation === 'sign' || op.operation === 'verify') && isMlDsaAlgorithm(op.algorithm)) {
      return this.mlDsaAvailable
    }
    return super.isOperationSupported(agentContext, operation)
  }

  public override async createKey<Type extends Kms.KmsCreateKeyType>(
    agentContext: AgentContext,
    options: Kms.KmsCreateKeyOptions<Type>,
  ): Promise<Kms.KmsCreateKeyReturn<Type>> {
    const type = options.type as unknown
    if (!isAkpJwk(type)) return super.createKey(agentContext, options)
    if (!isMlDsaAlgorithm(type.alg))
      throw new Kms.KeyManagementAlgorithmNotSupportedError(`alg '${type.alg}'`, this.backend)

    const keyId = options.keyId ?? randomUUID()
    if (options.keyId && (await this.mlDsaStorage.has(agentContext, keyId))) {
      throw new Kms.KeyManagementKeyExistsError(keyId, this.backend)
    }

    const { privateKey } = generateMlDsaKeyPair(type.alg.toLowerCase())
    const exported = privateKey.export({ format: 'jwk' }) as unknown as AkpPrivateJwk
    const privateJwk: AkpPrivateJwk = { kty: 'AKP', alg: type.alg, pub: exported.pub, priv: exported.priv, kid: keyId }
    await this.mlDsaStorage.set(agentContext, keyId, privateJwk as unknown as Kms.KmsJwkPrivate)

    return { keyId, publicJwk: toPublicJwk(privateJwk) } as unknown as Kms.KmsCreateKeyReturn<Type>
  }

  public override async importKey<Jwk extends Kms.KmsJwkPrivate>(
    agentContext: AgentContext,
    options: Kms.KmsImportKeyOptions<Jwk>,
  ): Promise<Kms.KmsImportKeyReturn<Jwk>> {
    const jwk = options.privateJwk as unknown
    if (!isAkpJwk(jwk)) return super.importKey(agentContext, options)
    const privateJwk = jwk as AkpPrivateJwk
    if (!isMlDsaAlgorithm(privateJwk.alg) || typeof privateJwk.priv !== 'string') {
      throw new Kms.KeyManagementError('Expected an AKP private JWK with an ML-DSA alg and a priv seed')
    }

    // Node derives the public key from the seed, so a mismatching `pub` is caught here.
    const derived = createPublicKey(privateKeyObject(privateJwk)).export({ format: 'jwk' }) as unknown as AkpPublicJwk
    if (derived.pub !== privateJwk.pub) throw new Kms.KeyManagementError('AKP JWK pub does not match its priv seed')

    const keyId = privateJwk.kid ?? randomUUID()
    if (await this.mlDsaStorage.has(agentContext, keyId)) throw new Kms.KeyManagementKeyExistsError(keyId, this.backend)
    const stored: AkpPrivateJwk = { ...privateJwk, kid: keyId }
    await this.mlDsaStorage.set(agentContext, keyId, stored as unknown as Kms.KmsJwkPrivate)

    return { keyId, publicJwk: toPublicJwk(stored) } as unknown as Kms.KmsImportKeyReturn<Jwk>
  }

  public override async sign(agentContext: AgentContext, options: Kms.KmsSignOptions): Promise<Kms.KmsSignReturn> {
    if (!isMlDsaAlgorithm(options.algorithm)) return super.sign(agentContext, options)

    const stored = (await this.mlDsaStorage.get(agentContext, options.keyId)) as unknown
    if (!stored) throw new Kms.KeyManagementKeyNotFoundError(options.keyId, [this.backend])
    if (!isAkpJwk(stored) || stored.alg !== options.algorithm) {
      throw new Kms.KeyManagementError(`Key '${options.keyId}' cannot be used with algorithm '${options.algorithm}'`)
    }

    const signature = sign(null, options.data, privateKeyObject(stored as AkpPrivateJwk))
    return { signature: new Uint8Array(signature) }
  }

  public override async verify(
    agentContext: AgentContext,
    options: Kms.KmsVerifyOptions,
  ): Promise<Kms.KmsVerifyReturn> {
    if (!isMlDsaAlgorithm(options.algorithm)) return super.verify(agentContext, options)

    let jwk: unknown
    if (options.key.keyId) {
      jwk = await this.mlDsaStorage.get(agentContext, options.key.keyId)
      if (!jwk) throw new Kms.KeyManagementKeyNotFoundError(options.key.keyId, [this.backend])
    } else {
      jwk = options.key.publicJwk
    }
    if (!isAkpJwk(jwk) || jwk.alg !== options.algorithm) {
      throw new Kms.KeyManagementError(`Key cannot be used with algorithm '${options.algorithm}'`)
    }

    const verified = verify(null, options.data, publicKeyObject(jwk), options.signature)
    if (!verified) return { verified: false }
    return { verified: true, publicJwk: toPublicJwk(jwk) as unknown as Kms.KmsJwkPublicAsymmetric }
  }
}
