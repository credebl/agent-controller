import type { AgentContext } from '@credo-ts/core'
import type { OpenBaoClient, OpenBaoKeyManagementServiceOptions } from '@sovio-id/credo-openbao-kms'

import { Kms, utils } from '@credo-ts/core'
import { OpenBaoKeyManagementService, OpenBaoNotFoundError, openBaoKeyId } from '@sovio-id/credo-openbao-kms'

import { isMlDsaAlgorithm, isNodeMlDsaAvailable, isPqcPreviewEnabled, type MlDsaAlgorithm } from '../pqcPreview'

import { type AkpPublicJwk, akpPublicJwkFromEncodedKey, isAkpJwk, verifyMlDsa } from './akp'

/** OpenBao 2.7+ Transit key types for ML-DSA (FIPS 204). */
const TRANSIT_ML_DSA_TYPES: Record<MlDsaAlgorithm, string> = {
  'ML-DSA-44': 'mldsa-44',
  'ML-DSA-65': 'mldsa-65',
  'ML-DSA-87': 'mldsa-87',
}

function mlDsaAlgorithmForTransitType(type: string): MlDsaAlgorithm | undefined {
  return (Object.entries(TRANSIT_ML_DSA_TYPES) as [MlDsaAlgorithm, string][]).find(([, t]) => t === type)?.[0]
}

/**
 * PQC PREVIEW: OpenBao Transit backend with ML-DSA signing.
 *
 * The OpenBao adapter only maps ECDSA, Ed25519 and RSA. This subclass adds Transit `mldsa-44/65/87` keys: the private
 * key is generated and kept in OpenBao, Transit signs the raw message (pure ML-DSA, no prehash, empty context) and
 * signatures are verified locally with `node:crypto`. Everything else is handled by the adapter unchanged.
 *
 * Importing an existing ML-DSA key into Transit (BYOK) is not supported; imported AKP keys go to the Node KMS.
 */
export class MlDsaOpenBaoKeyManagementService extends OpenBaoKeyManagementService {
  readonly #client: OpenBaoClient
  readonly #writeEnabled: boolean
  readonly #mlDsaEnabled: () => boolean
  readonly #publicKeys = new Map<string, AkpPublicJwk>()

  public constructor(options: OpenBaoKeyManagementServiceOptions & { mlDsaEnabled: () => boolean }) {
    const { mlDsaEnabled, ...adapterOptions } = options
    super(adapterOptions)
    this.#client = options.client
    this.#writeEnabled = options.writeEnabled ?? true
    this.#mlDsaEnabled = mlDsaEnabled
  }

  private isMlDsaUsable(): boolean {
    return this.#mlDsaEnabled() && isPqcPreviewEnabled() && isNodeMlDsaAvailable()
  }

  public override isOperationSupported(agentContext: AgentContext, operation: Kms.KmsOperation): boolean {
    if (operation.operation === 'createKey' && operation.type.kty === 'AKP') {
      return this.#writeEnabled && this.isMlDsaUsable() && isMlDsaAlgorithm(operation.type.alg)
    }
    if ((operation.operation === 'sign' || operation.operation === 'verify') && isMlDsaAlgorithm(operation.algorithm)) {
      return this.isMlDsaUsable()
    }
    if (operation.operation === 'importKey' && (operation.privateJwk.kty as string) === 'AKP') return false
    return super.isOperationSupported(agentContext, operation)
  }

  public override async getPublicKey(agentContext: AgentContext, keyId: string): Promise<Kms.KmsJwkPublic | null> {
    const cached = this.#publicKeys.get(this.cacheKey(agentContext, keyId))
    if (cached) return cached as unknown as Kms.KmsJwkPublic
    try {
      return await super.getPublicKey(agentContext, keyId)
    } catch (error) {
      // The adapter cannot represent a Transit ML-DSA key as a JWK and throws for it.
      if (!(error instanceof Kms.KeyManagementError)) throw error
      const mlDsaKey = await this.readMlDsaKey(agentContext, keyId)
      if (!mlDsaKey) throw error
      return mlDsaKey as unknown as Kms.KmsJwkPublic
    }
  }

  public override clearPublicKeyCache(): void {
    this.#publicKeys.clear()
    super.clearPublicKeyCache()
  }

  public override async createKey<Type extends Kms.KmsCreateKeyType>(
    agentContext: AgentContext,
    options: Kms.KmsCreateKeyOptions<Type>,
  ): Promise<Kms.KmsCreateKeyReturn<Type>> {
    if (options.type.kty !== 'AKP') return super.createKey(agentContext, options)

    const alg = (options.type as { alg?: string }).alg
    if (!this.isMlDsaUsable() || !isMlDsaAlgorithm(alg)) {
      throw new Kms.KeyManagementAlgorithmNotSupportedError(`kty 'AKP' with alg '${alg}'`, this.backend)
    }
    if (!this.#writeEnabled) throw new Kms.KeyManagementError('OpenBao is read only (OPENBAO_WRITE_ENABLED=false)')

    const keyId = openBaoKeyId(options.keyId ?? utils.uuid())
    const name = this.keyName(agentContext, keyId)
    const key = await this.#client.createKey(name, TRANSIT_ML_DSA_TYPES[alg] as never)
    // Transit silently returns an existing key, also if its type differs.
    if ((key.type as string) !== TRANSIT_ML_DSA_TYPES[alg])
      throw new Kms.KeyManagementKeyExistsError(keyId, this.backend)

    const publicJwk = this.publicJwkFromTransitKey(key, keyId)
    if (!publicJwk) throw new Kms.KeyManagementError(`Could not read the ML-DSA public key of OpenBao key '${name}'`)
    this.#publicKeys.set(this.cacheKey(agentContext, keyId), publicJwk)
    return { keyId, publicJwk } as unknown as Kms.KmsCreateKeyReturn<Type>
  }

  public override async deleteKey(agentContext: AgentContext, options: { keyId: string }): Promise<boolean> {
    this.#publicKeys.delete(this.cacheKey(agentContext, options.keyId))
    return super.deleteKey(agentContext, options)
  }

  public override async sign(agentContext: AgentContext, options: Kms.KmsSignOptions): Promise<Kms.KmsSignReturn> {
    if (!isMlDsaAlgorithm(options.algorithm)) return super.sign(agentContext, options)
    if (!this.isMlDsaUsable()) {
      throw new Kms.KeyManagementAlgorithmNotSupportedError(`algorithm '${options.algorithm}'`, this.backend)
    }

    const publicJwk = await this.readMlDsaKey(agentContext, options.keyId)
    if (!publicJwk) throw new Kms.KeyManagementKeyNotFoundError(options.keyId, [this.backend])
    if (publicJwk.alg !== options.algorithm) {
      throw new Kms.KeyManagementError(
        `Key '${options.keyId}' is an ${publicJwk.alg} key and cannot sign with ${options.algorithm}`,
      )
    }

    // Pure ML-DSA over the message itself: no hash path, no prehash, empty context.
    const signature = await this.#client.sign(this.keyName(agentContext, options.keyId), { input: options.data })
    const encoded = signature.split(':').pop() ?? ''
    return { signature: new Uint8Array(Buffer.from(encoded, 'base64')) }
  }

  public override async verify(
    agentContext: AgentContext,
    options: Kms.KmsVerifyOptions,
  ): Promise<Kms.KmsVerifyReturn> {
    if (!isMlDsaAlgorithm(options.algorithm)) return super.verify(agentContext, options)

    let publicJwk: AkpPublicJwk | null = null
    if ('publicJwk' in options.key && options.key.publicJwk) {
      publicJwk = isAkpJwk(options.key.publicJwk) ? (options.key.publicJwk as unknown as AkpPublicJwk) : null
    } else if ('keyId' in options.key && options.key.keyId) {
      publicJwk = await this.readMlDsaKey(agentContext, options.key.keyId)
    }
    if (!publicJwk || publicJwk.alg !== options.algorithm) return { verified: false }

    const verified = verifyMlDsa(publicJwk, options.data, options.signature)
    return verified ? { verified: true, publicJwk: publicJwk as unknown as Kms.KmsJwkPublic } : { verified: false }
  }

  private async readMlDsaKey(agentContext: AgentContext, keyId: string): Promise<AkpPublicJwk | null> {
    const cacheKey = this.cacheKey(agentContext, keyId)
    const cached = this.#publicKeys.get(cacheKey)
    if (cached) return cached
    try {
      const key = await this.#client.getKey(this.keyName(agentContext, keyId))
      const publicJwk = this.publicJwkFromTransitKey(key, keyId)
      if (publicJwk) this.#publicKeys.set(cacheKey, publicJwk)
      return publicJwk
    } catch (error) {
      if (error instanceof OpenBaoNotFoundError) return null
      throw error
    }
  }

  private publicJwkFromTransitKey(
    key: { type: string; keys: Record<string, { public_key?: string }>; latest_version?: number },
    keyId: string,
  ): AkpPublicJwk | null {
    const alg = mlDsaAlgorithmForTransitType(key.type)
    if (!alg) return null
    const versions = Object.keys(key.keys).map(Number)
    const latest = key.latest_version ?? Math.max(...versions)
    const encoded = key.keys[String(latest)]?.public_key
    if (!encoded) return null
    return { ...akpPublicJwkFromEncodedKey(alg, encoded), kid: keyId }
  }

  private cacheKey(agentContext: AgentContext, keyId: string): string {
    return `${this.scopeFor(agentContext)}|${keyId}`
  }
}
