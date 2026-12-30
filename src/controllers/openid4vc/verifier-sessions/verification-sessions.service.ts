import type {
  CreateAuthorizationRequest,
  OpenId4VCDCQLVerificationSessionRecord,
  OpenId4VcIssuerX5cOptions,
} from '../types/verifier.types'
import type { Request as Req } from 'express'

import {
  JsonTransformer,
  Mdoc,
  MdocDeviceResponse,
  TypedArrayEncoder,
  W3cJsonLdVerifiablePresentation,
  W3cJwtVerifiablePresentation,
  W3cV2JwtVerifiablePresentation,
  W3cV2SdJwtVerifiablePresentation,
  X509Service,
} from '@credo-ts/core'
import {
  OpenId4VcJwtIssuerDid,
  OpenId4VcVerificationSessionRepository,
  OpenId4VcVerificationSessionState,
} from '@credo-ts/openid4vc'
import { injectable } from 'tsyringe'

import { SignerMethod } from '../../../enums'
import { ConflictError } from '../../../errors/errors'
import { verifyBitstringStatus } from '../../../utils/bitstringStatusVerifier'
import { assertDcqlLdpVcTypeValuesExpanded } from '../../../utils/dcql'
import { extractPresentationCredentials } from '../../../utils/w3cPresentationStatus'
import { ResponseModeEnum, ClientIdPrefix } from '../types/verifier.types'

const BITSTRING_STATUS_METADATA_KEY = 'bitstringStatus'

interface StoredRevocationOutcome {
  checked: boolean
  revoked: boolean
  verified: boolean
  presentations: unknown[]
}

@injectable()
export class VerificationSessionsService {
  public async createProofRequest(agentReq: Req, dto: CreateAuthorizationRequest) {
    const verifier = agentReq.agent.modules.openid4vc.verifier
    if (!verifier) throw new Error('OID4VC verifier module not initialized')

    const { requestSigner, parsedCertificate } = await this.resolveRequestSigner(agentReq, dto.requestSigner)
    const options: any = {
      requestSigner,
      verifierId: dto.verifierId,
      version: dto.version,
    }

    if (dto.responseMode === ResponseModeEnum.DC_API || dto.responseMode === ResponseModeEnum.DC_API_JWT) {
      options.expectedOrigins = dto.expectedOrigins
    }

    this.validatePresentationDetails(dto)

    if (dto.responseMode) options.responseMode = dto.responseMode
    if (dto.presentationExchange) {
      options.presentationExchange = dto.presentationExchange
    } else {
      options.dcql = dto.dcql
    }

    if (parsedCertificate) {
      parsedCertificate.publicJwk.keyId = requestSigner.keyId
      options.requestSigner.x5c = [parsedCertificate]
    }
    return (await verifier.createAuthorizationRequest(options)) as any
  }

  private async resolveRequestSigner(
    agentReq: Req,
    requestSignerDto: CreateAuthorizationRequest['requestSigner'],
  ): Promise<{ requestSigner: any; parsedCertificate?: any }> {
    if (requestSignerDto.method === SignerMethod.Did) {
      const requestSigner = requestSignerDto
      const didToResolve = requestSignerDto.didUrl
      if (!didToResolve) {
        throw new Error('No DID provided to resolve (neither requestSigner.didUrl nor verifierDid present)')
      }

      const didDocument = await agentReq.agent.dids.resolveDidDocument(didToResolve)

      let verifierDidUrl: string | undefined = undefined
      if (didDocument.verificationMethod?.[0]?.id) {
        verifierDidUrl = didDocument.verificationMethod[0].id
      }

      if (!verifierDidUrl) {
        throw new Error('No matching verification method found on verifier DID document')
      }

      if (!requestSigner.didUrl || !String(requestSigner.didUrl).includes('#')) {
        requestSigner.didUrl = verifierDidUrl
      }

      return {
        requestSigner: { method: 'did', didUrl: verifierDidUrl },
      }
    }

    const requestSigner = requestSignerDto as OpenId4VcIssuerX5cOptions
    const parsedCertificate = X509Service.parseCertificate(agentReq.agent.context, {
      encodedCertificate: requestSigner.x5c[0],
    })
    requestSigner.issuer = parsedCertificate.sanUriNames[0]
    requestSigner.clientIdPrefix = requestSigner.clientIdPrefix ?? ClientIdPrefix.X509Hash

    return {
      requestSigner,
      parsedCertificate,
    }
  }

  private validatePresentationDetails(dto: CreateAuthorizationRequest) {
    if (dto.presentationExchange && dto.dcql) {
      throw new Error('Only one of presentationExchange or dcql can be provided, not both')
    }
    if (!dto.presentationExchange && !dto.dcql) {
      throw new Error('Either presentationExchange or dcql must be provided')
    }
    if (dto.dcql) assertDcqlLdpVcTypeValuesExpanded(dto.dcql)
  }

  public async findVerificationSessionsByQuery(
    agentReq: Req,
    publicVerifierId?: string,
    payloadState?: string,
    state?: OpenId4VcVerificationSessionState,
    authorizationRequestUri?: string,
    nonce?: string,
    authorizationRequestId?: string,
  ) {
    return await agentReq.agent.modules.openid4vc.verifier?.findVerificationSessionsByQuery({
      verifierId: publicVerifierId,
      payloadState,
      state,
      authorizationRequestUri,
      nonce,
      authorizationRequestId,
    })
  }

  public async getVerificationSessionsById(agentReq: Req, verificationSessionId: string) {
    const verifier = agentReq.agent.modules.openid4vc.verifier
    if (!verifier) {
      throw new Error('OID4VC verifier module not initialized')
    }
    return await verifier.getVerificationSessionById(verificationSessionId)
  }

  public async getVerifiedAuthorizationResponse(request: Req, verificationSessionId: string) {
    const verifier = request.agent.modules.openid4vc.verifier
    if (!verifier) {
      throw new Error('OID4VC verifier module not initialized')
    }
    const verificationSession = await verifier.getVerificationSessionById(verificationSessionId)
    if (!verificationSession) {
      throw new Error(`Verification session with id ${verificationSessionId} not found`)
    }
    this.assertResponseVerified(verificationSession)
    const verified = await verifier.getVerifiedAuthorizationResponse(verificationSession.id)
    if (!verified) {
      throw new Error(`No verified response found for verification session with id ${verificationSessionId}`)
    }
    const presentations = await Promise.all(
      (verified.presentationExchange?.presentations ?? Object.values(verified.dcql?.presentations ?? {}))
        .flat()
        .map(async (presentation: any) => {
          if (presentation instanceof W3cJsonLdVerifiablePresentation) {
            return {
              pretty: presentation.toJson(),
              encoded: presentation.toJson(),
            }
          }

          if (presentation instanceof W3cJwtVerifiablePresentation) {
            return {
              pretty: JsonTransformer.toJSON(presentation.presentation),
              encoded: presentation.serializedJwt,
            }
          }

          // VCDM 2.0 vp+jwt (answers a jwt_vc_json query, like a VCDM 1.1 jwt_vp) and vp+sd-jwt
          if (
            presentation instanceof W3cV2JwtVerifiablePresentation ||
            presentation instanceof W3cV2SdJwtVerifiablePresentation
          ) {
            return {
              pretty: JsonTransformer.toJSON(presentation.resolvedPresentation),
              encoded: presentation.encoded,
            }
          }

          if (presentation instanceof MdocDeviceResponse) {
            const docs = (presentation.deviceResponse.documents ?? []).map((rawDoc) => new Mdoc(rawDoc.issuerSigned))
            return {
              pretty: JsonTransformer.toJSON({
                documents: docs.map((doc) => ({
                  doctype: doc.docType,
                  alg: doc.alg,
                  base64Url: doc.base64Url,
                  validityInfo: doc.validityInfo,
                  issuerSignedNamespaces: Object.entries(doc.issuerSignedNamespaces).map(
                    ([nameSpace, nameSpacEntries]) => [
                      nameSpace,
                      // TODO: Address it later to check whether the received Uint8Array is an image or not.
                      Object.entries(nameSpacEntries).map(([key, value]) =>
                        value instanceof Uint8Array
                          ? [`base64:${key}`, `data:image/jpeg;base64,${TypedArrayEncoder.toBase64(value)}`]
                          : [key, value],
                      ),
                    ],
                  ),
                })),
              }),
              encoded: presentation.encoded,
            }
          }

          return {
            pretty: {
              ...presentation,
              compact: undefined,
            },
            encoded: presentation.compact,
          }
        }) ?? [],
    )
    const storedRevocation = verificationSession.metadata?.get(BITSTRING_STATUS_METADATA_KEY) as
      StoredRevocationOutcome | null | undefined

    const dcqlSubmission = verified?.dcql
      ? Object.entries(verified.dcql.presentations).flatMap(([queryCredentialId, presentations]) =>
          presentations.map((_, presentationIndex) => ({
            queryCredentialId,
            presentationIndex,
          })),
        )
      : undefined

    return {
      verificationSessionId: verificationSession?.id,
      responseStatus: verificationSession?.state,
      error: verificationSession?.errorMessage,
      revocation: storedRevocation ?? undefined,
      //authorizationRequest,

      presentations: presentations,

      submission: verified!.presentationExchange?.submission,
      definition: verified!.presentationExchange?.definition,
      transactionDataSubmission: verified!.transactionData,

      // dcqlQuery,
      dcqlSubmission: verified!.dcql
        ? { ...verified!.dcql.presentationResult, vpTokenMapping: dcqlSubmission }
        : undefined,
    } as any
  }

  public async verifyAuthorizationResponse(
    agentReq: Req,
    verifydcqlProofRquest: OpenId4VCDCQLVerificationSessionRecord,
  ) {
    const verifier = agentReq.agent.modules.openid4vc.verifier
    if (!verifier) {
      throw new Error('OID4VC verifier module not initialized')
    }
    const result = (await verifier.verifyAuthorizationResponse({ ...verifydcqlProofRquest })) as any
    const revocation = await this.buildRevocationMetadata(agentReq, result)
    await this.persistRevocationOutcome(agentReq, verifydcqlProofRquest.verificationSessionId, revocation)
    return { ...result, revocation }
  }

  private async persistRevocationOutcome(
    agentReq: Req,
    verificationSessionId: string | undefined,
    revocation: StoredRevocationOutcome,
  ): Promise<void> {
    if (!verificationSessionId) {
      return
    }

    const verifier = agentReq.agent.modules.openid4vc.verifier
    const verificationSession = await verifier.getVerificationSessionById(verificationSessionId)
    if (!verificationSession) {
      throw new Error(`Verification session with id ${verificationSessionId} not found`)
    }

    verificationSession.metadata.set(BITSTRING_STATUS_METADATA_KEY, revocation)
    const repository = agentReq.agent.dependencyManager.resolve(OpenId4VcVerificationSessionRepository)
    await repository.update(agentReq.agent.context, verificationSession)
  }

  private async buildRevocationMetadata(agentReq: Req, result: any) {
    const presentations = [
      ...Object.values(result?.presentationExchange?.presentations ?? {}),
      ...Object.values(result?.dcql?.presentations ?? {}),
    ].flat() as any[]

    const results = await Promise.all(
      presentations.map(async (presentation, presentationIndex) => {
        const credentials = extractPresentationCredentials(presentation)
        const credentialResults = await Promise.all(
          credentials.map(async (credential, credentialIndex) => ({
            credentialIndex,
            ...(await verifyBitstringStatus(agentReq.agent.context, credential)),
          })),
        )
        return { presentationIndex, credentials: credentialResults }
      }),
    )

    const credentials = results.flatMap((presentation) => presentation.credentials)
    return {
      checked: credentials.some((credential) => credential.checked),
      revoked: credentials.some((credential) => credential.revoked),
      verified: credentials.every((credential) => credential.verified),
      presentations: results,
    }
  }

  /**
   * credo only returns the verified response of a session in the ResponseVerified state and throws a
   * plain "invalid state" error otherwise, which reaches the client as a 500. Report the session's own
   * state (and its error, if it failed) as a 409 instead.
   */
  private assertResponseVerified(session: {
    id: string
    state: OpenId4VcVerificationSessionState
    errorMessage?: string
  }): void {
    if (session.state === OpenId4VcVerificationSessionState.ResponseVerified) {
      return
    }
    if (session.state === OpenId4VcVerificationSessionState.Error) {
      throw new ConflictError(
        `Verification session ${session.id} failed: ${session.errorMessage ?? 'no error message recorded'}`,
      )
    }
    throw new ConflictError(`Verification session ${session.id} has no verified response yet (state: ${session.state})`)
  }
}
