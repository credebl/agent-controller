import type {
  AgentInfo,
  AgentToken,
  SafeW3cJsonLdVerifyCredentialOptions,
  VerifyCredentialResponse,
  SdJwtVcSignCredentialOptions,
  SdJwtVcVerifyCredentialOptions,
  SdJwtVcVerifyResponse,
  CustomW3cJsonLdSignCredentialOptions,
  SignDataOptions,
  VerifyDataOptions,
} from '../types'
import type { Request as Req } from 'express'

import {
  JsonTransformer,
  W3cCredential,
  W3cJsonLdVerifiableCredential,
  TypedArrayEncoder,
  ClaimFormat,
  W3cCredentialRecord,
  DidDocument,
  Jwt,
  verkeyToPublicJwk,
  getKmsKeyIdForVerifiacationMethod,
  getPublicJwkFromVerificationMethod,
  W3cV2DataIntegrityVerifiableCredential,
  type VerificationMethod,
} from '@credo-ts/core'
import { Controller, Get, Route, Tags, Security, Request, Post, Body, Query } from '@tsoa/runtime'
import jwt from 'jsonwebtoken'
import { injectable } from 'tsyringe'

import { AgentRole, SCOPES } from '../../enums'
import ErrorHandlingService from '../../errorHandlingService'
import { BadRequestError } from '../../errors/errors'
import { verifyBitstringStatus } from '../../utils/bitstringStatusVerifier'
import { ALGORITHM_MAP } from '../../utils/constant'
import { signSdJwtVcCredential } from '../../utils/sdJwtVcSigner'
import { isSdJwtCredential, verifySdJwtVcCredential } from '../../utils/sdJwtVcVerifier'
import { CREDENTIALS_V2_CONTEXT_URL } from '../../vc-jsonld/constants'
import { hasDataIntegrityProof } from '../../vc-jsonld/ldpV2Record'
import { verifyV2Credential } from '../../vc-jsonld/verifyV2Credential'

const BITSTRING_STATUS_LIST_ENTRY_TYPE = 'BitstringStatusListEntry'

@Tags('Agent')
@Route('/agent')
@injectable()
export class AgentController extends Controller {
  /**
   * Retrieve basic agent information
   */
  @Security('jwt', [SCOPES.TENANT_AGENT, SCOPES.DEDICATED_AGENT, SCOPES.MULTITENANT_BASE_AGENT])
  @Get('/')
  public async getAgentInfo(@Request() request: Req): Promise<AgentInfo> {
    try {
      // TODO: Need to update this config payload based on modules like didcom amd openid4vc
      return {
        label: request.agent.context.contextCorrelationId,
        endpoints: request.agent.modules.didcomm.config.endpoints,
        isInitialized: request.agent.isInitialized,
        publicDid: undefined,
      }
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Retrieve agent token
   */
  @Post('/token')
  @Security('apiKey')
  public async getAgentToken(@Request() request: Req): Promise<AgentToken> {
    let token
    const genericRecords = await request.agent.genericRecords.findAllByQuery({ hasSecretKey: 'true' })
    const secretKey = genericRecords[0]?.content.secretKey as string
    if (!secretKey) {
      throw new Error('SecretKey not found')
    }
    if (!('tenants' in request.agent.modules)) {
      token = jwt.sign({ role: AgentRole.RestRootAgent }, secretKey)
    } else {
      token = jwt.sign({ role: AgentRole.RestRootAgentWithTenants }, secretKey)
    }
    return {
      token: token,
    }
  }

  /**
   * Verify data using a key
   *
   * @param body Verify options
   *  data - Data has to be in base64 format
   *  publicKeyBase58 - Public key in base58 format
   *  signature - Signature in base64 format
   * @returns isValidSignature - true if signature is valid, false otherwise
   */
  @Security('jwt', [SCOPES.TENANT_AGENT, SCOPES.DEDICATED_AGENT])
  @Post('/verify')
  public async verify(@Request() request: Req, @Body() body: VerifyDataOptions): Promise<{ verified: boolean }> {
    try {
      if (!body.data || !body.signature || !body.publicKeyBase58 || !body.keyType) {
        throw new BadRequestError(
          'Missing required fields: data, signature, publicKeyBase58, and keyType are required.',
        )
      }

      // Convert verkey to JWK
      const publicJwkWrapper = verkeyToPublicJwk(body.publicKeyBase58)
      const publicJwk = (publicJwkWrapper as any).jwk?.jwk ?? (publicJwkWrapper as any).jwk ?? publicJwkWrapper

      const result = await request.agent.kms.verify({
        data: TypedArrayEncoder.fromBase64(body.data),
        signature: TypedArrayEncoder.fromBase64(body.signature),
        key: {
          publicJwk: publicJwk as any,
        },
        algorithm: (ALGORITHM_MAP[body.keyType.toLowerCase()] || body.keyType) as any,
      })

      return { verified: result.verified }
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Sign a W3C JSON-LD credential (`jsonLd`), an SD-JWT VC (`sdJwt`) or raw data (`rawData`), without an exchange protocol
   */
  @Security('jwt', [SCOPES.TENANT_AGENT, SCOPES.DEDICATED_AGENT])
  @Post('/credential/sign')
  public async signCredential(
    @Request() request: Req,
    @Query('storeCredential') storeCredential: boolean,
    @Query('dataTypeToSign') dataTypeToSign: 'rawData' | 'jsonLd' | 'sdJwt',
    @Body() body: CustomW3cJsonLdSignCredentialOptions | SdJwtVcSignCredentialOptions | SignDataOptions,
  ) {
    try {
      const typeToSign = (dataTypeToSign || 'rawData').toLowerCase()
      request.agent.config.logger.info(
        `[SignCredential] dataTypeToSign: ${dataTypeToSign}, typeToSign: ${typeToSign}, storeCredential: ${storeCredential}`,
      )

      if (typeToSign === 'jsonld') {
        if (!(body as CustomW3cJsonLdSignCredentialOptions).credential) {
          throw new BadRequestError('Missing "credential" for JSON-LD signing.')
        }
        return await this.signJsonLd(request, body as CustomW3cJsonLdSignCredentialOptions, storeCredential)
      }

      if (typeToSign === 'sdjwt') {
        if (storeCredential) {
          throw new BadRequestError('"storeCredential" is not supported for SD-JWT VCs.')
        }
        return await signSdJwtVcCredential(
          request.agent.context,
          request.agent.sdJwtVc,
          body as SdJwtVcSignCredentialOptions,
        )
      }

      return await this.signRawData(request, body as SignDataOptions)
    } catch (error) {
      const err = error as any
      request.agent.config.logger.error(`[SignCredential] Error: ${err.message}`, { stack: err.stack })
      throw ErrorHandlingService.handle(error)
    }
  }

  private async signJsonLd(request: Req, body: CustomW3cJsonLdSignCredentialOptions, storeCredential: boolean) {
    const credentialData = body as any

    // Ensure signerOptions is populated if top-level fields are provided
    if (!credentialData.signerOptions && (credentialData.verificationMethod || credentialData.proofType)) {
      credentialData.signerOptions = {
        verificationMethod: credentialData.verificationMethod,
        type: credentialData.proofType,
        method: 'did', // default to did if not specified
      }
    }

    credentialData.format = ClaimFormat.LdpVc
    // Parse the credential here: Credo's W3cCredential constructor keeps only `id` and `type` of a
    // credentialStatus, which would drop BitstringStatusListEntry's statusPurpose/statusListIndex/etc.
    if (credentialData.credential && !(credentialData.credential instanceof W3cCredential)) {
      credentialData.credential = JsonTransformer.fromJSON(credentialData.credential, W3cCredential)
    }
    const signedCredential = (await request.agent.w3cCredentials.signCredential(
      credentialData,
    )) as W3cJsonLdVerifiableCredential

    if (storeCredential) {
      const record = W3cCredentialRecord.fromCredential(signedCredential)
      return await request.agent.w3cCredentials.store({ record })
    }
    return signedCredential.toJson()
  }

  private async signRawData(request: Req, body: SignDataOptions) {
    if (!body.data) throw new BadRequestError('Missing "data" for raw data signing.')

    const kmsKeyId = await this.resolveKmsKeyId(request, body)

    const signature = await request.agent.kms.sign({
      data: TypedArrayEncoder.fromBase64(body.data),
      keyId: kmsKeyId as string,
      algorithm: (body.keyType ? ALGORITHM_MAP[body.keyType.toLowerCase()] || body.keyType : 'EdDSA') as any,
    })

    return TypedArrayEncoder.toBase64(signature.signature)
  }

  private async resolveKmsKeyId(request: Req, body: SignDataOptions): Promise<string> {
    const hasDidOrMethod = body.did || body.method
    const hasPublicKey = body.publicKeyBase58 && body.keyType
    if (!hasDidOrMethod && !hasPublicKey) {
      throw new BadRequestError('Either (did or method) OR (publicKeyBase58 and keyType) must be provided.')
    }

    if (!hasDidOrMethod) {
      return body.publicKeyBase58
    }

    let kmsKeyId: string | undefined = undefined
    let didDocument: DidDocument | undefined | null = undefined

    const dids = await request.agent.dids.getCreatedDids({
      method: body.method || undefined,
      did: body.did || undefined,
    })

    const didRecord = dids[0]
    if (didRecord) {
      didDocument = didRecord.didDocument
      if (didRecord.keys && didRecord.keys.length > 0) {
        kmsKeyId = didRecord.keys[0].kmsKeyId
      }
    }

    if (!didDocument && body.did) {
      const resolution = await request.agent.dids.resolve(body.did)
      didDocument = resolution.didDocument
    }

    if (!didDocument) {
      throw new BadRequestError('No DID document found.')
    }

    if (!kmsKeyId) {
      const verificationMethod = didDocument.verificationMethod?.[0]
      if (!verificationMethod) {
        throw new BadRequestError('No verification method found on DID document.')
      }

      // Try multiple ways to get the kmsKeyId
      const derivedKeyId = getKmsKeyIdForVerifiacationMethod(verificationMethod)
      // Keys imported without a kms key id use the base58 public key; 2020 and Multikey VMs only carry publicKeyMultibase
      const publicKeyBase58 =
        (verificationMethod as any).publicKeyBase58 ?? publicKeyBase58FromVerificationMethod(verificationMethod)
      const vmId = verificationMethod.id || ''
      const idPart = vmId.includes('#') ? vmId.split('#')[1] : undefined

      kmsKeyId = (derivedKeyId || publicKeyBase58 || idPart || vmId) as string

      request.agent.config.logger.info(`[SignCredential] Resolved kmsKeyId via fallback: ${kmsKeyId}`)
    }

    return kmsKeyId
  }

  /**
   * Verify a W3C credential (JSON-LD or JWT) or an SD-JWT VC, without an exchange protocol
   */
  @Security('jwt', [SCOPES.TENANT_AGENT, SCOPES.DEDICATED_AGENT])
  @Post('/credential/verify')
  public async verifyCredential(
    @Request() request: Req,
    @Body() credentialToVerify: SafeW3cJsonLdVerifyCredentialOptions | SdJwtVcVerifyCredentialOptions | any,
  ): Promise<VerifyCredentialResponse | SdJwtVcVerifyResponse> {
    try {
      const { credential, ...credentialOptions } = credentialToVerify ?? {}
      if (!credential) {
        throw new BadRequestError('Missing "credential" to verify.')
      }

      if (isSdJwtCredential(credential)) {
        return await verifySdJwtVcCredential(request.agent.context, request.agent.sdJwtVc, credentialToVerify)
      }

      const isV2 = this.isVcdm2Credential(credential)
      const credoVerificationOptions = this.withDisabledCredoStatusCheck(credential, credentialOptions)
      let signedCred: any

      if (typeof credential === 'string') {
        signedCred = isV2
          ? await request.agent.w3cV2Credentials.verifyCredential({ credential, ...credoVerificationOptions })
          : ((await request.agent.w3cCredentials.verifyCredential({
              credential,
              ...credoVerificationOptions,
            })) as unknown as {
              isValid: boolean
              [key: string]: unknown
            })
      } else if (isV2 && hasDataIntegrityProof(credential)) {
        // DataIntegrityProof (e.g. eddsa-jcs-2022) is verified by Credo; the status is checked below.
        signedCred = await request.agent.w3cV2Credentials.verifyCredential({
          credential: W3cV2DataIntegrityVerifiableCredential.fromObject(credential),
          ...credoVerificationOptions,
        })
      } else if (isV2) {
        if (credentialOptions.trustedIssuers !== undefined) {
          throw new BadRequestError('"trustedIssuers" is not supported for VCDM 2.0 JSON-LD credentials.')
        }
        signedCred = await verifyV2Credential(request.agent.context, { credential, ...credentialOptions })
      } else {
        const transformedCredential = JsonTransformer.fromJSON(credential, W3cJsonLdVerifiableCredential)
        signedCred = (await request.agent.w3cCredentials.verifyCredential({
          credential: transformedCredential,
          ...credoVerificationOptions,
        })) as unknown as { isValid: boolean; [key: string]: unknown }
      }

      const status = await verifyBitstringStatus(request.agent.context, credential)
      const verified = signedCred.isValid && status.verified && !status.revoked

      return {
        ...signedCred,
        isValid: verified,
        verified,
        revocation: status,
      }
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  private withDisabledCredoStatusCheck(credential: unknown, options: Record<string, unknown>): Record<string, unknown> {
    if ('verifyCredentialStatus' in options || !this.hasBitstringStatusEntry(credential)) {
      return options
    }
    return { ...options, verifyCredentialStatus: false }
  }

  private hasBitstringStatusEntry(credential: unknown): boolean {
    let claims: Record<string, unknown> | undefined

    if (typeof credential === 'string') {
      try {
        const additionalClaims = (Jwt.fromSerializedJwt(credential).payload.additionalClaims ?? {}) as Record<
          string,
          unknown
        >
        claims = (additionalClaims.vc as Record<string, unknown> | undefined) ?? additionalClaims
      } catch {
        return false
      }
    } else if (credential && typeof credential === 'object') {
      claims = credential as Record<string, unknown>
    }

    const raw = claims?.credentialStatus
    const statuses = Array.isArray(raw) ? raw : [raw]
    return statuses.some((status) => {
      if (!status || typeof status !== 'object' || Array.isArray(status)) {
        return false
      }
      const type = (status as Record<string, unknown>).type
      const types = typeof type === 'string' ? [type] : Array.isArray(type) ? type : []
      return types.includes(BITSTRING_STATUS_LIST_ENTRY_TYPE)
    })
  }

  private isVcdm2Credential(credential: unknown): boolean {
    if (typeof credential === 'string') {
      try {
        const claims = (Jwt.fromSerializedJwt(credential).payload.additionalClaims ?? {}) as Record<string, unknown>
        const vc = claims.vc as Record<string, unknown> | undefined
        return this.hasV2Context(vc ?? claims)
      } catch {
        return false
      }
    }

    return this.hasV2Context(credential)
  }

  private hasV2Context(credential: unknown): boolean {
    if (!credential || typeof credential !== 'object') {
      return false
    }
    const context = (credential as Record<string, unknown>)['@context']
    const contexts = Array.isArray(context) ? context : [context]
    return contexts.includes(CREDENTIALS_V2_CONTEXT_URL)
  }
}

function publicKeyBase58FromVerificationMethod(verificationMethod: VerificationMethod): string | undefined {
  try {
    const { publicKey } = getPublicJwkFromVerificationMethod(verificationMethod)
    return publicKey.kty === 'OKP' ? TypedArrayEncoder.toBase58(publicKey.publicKey) : undefined
  } catch {
    return undefined
  }
}
