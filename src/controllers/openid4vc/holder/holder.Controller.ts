import type {
  AcceptProofRequest,
  AuthorizeRequestCredentialOffer,
  DeleteCredentialBody,
  ImportCredentialBody,
  ImportCredentialResponse,
  RequestCredentialBody,
  ResolveCredentialOfferBody,
  ResolveProofRequest,
} from '../types/holder.types'
import type { Request as Req } from 'express'

import { Body, Controller, Get, Post, Query, Route, Security, Tags, Request, Delete } from '@tsoa/runtime'
import { injectable } from 'tsyringe'

import { SCOPES } from '../../../enums/enum'

import { credentialImportService } from './credentialImport.service'
import { holderService } from './holder.service'

@Tags('oid4vc holders')
@Security('jwt', [SCOPES.TENANT_AGENT, SCOPES.DEDICATED_AGENT])
@Route('openid4vc/holder')
@injectable()
export class HolderController extends Controller {
  /**
   * Get SdJwt type of credentials
   */
  @Get('/sd-jwt-vcs')
  public async getSdJwtCredentials(
    @Request() request: Req,
    @Query('q') q?: string,
    @Query('page') page?: number,
    @Query('pageSize') pageSize?: number,
    @Query('credentialType') credentialType?: string,
    @Query('vct') vct?: string,
  ) {
    return await holderService.getSdJwtCredentials(request, { q, page, pageSize, credentialType, vct })
  }

  /**
   * Fetch all mso mdoc credentials in wallet
   */
  @Get('/mdoc-vcs')
  public async getMdocCredentials(
    @Request() request: Req,
    @Query('q') q?: string,
    @Query('page') page?: number,
    @Query('pageSize') pageSize?: number,
    @Query('credentialType') credentialType?: string,
    @Query('docType') docType?: string,
  ) {
    return await holderService.getMdocCredentials(request, { q, page, pageSize, credentialType, docType })
  }

  /**
   * Fetch all W3C credentials in wallet
   */
  @Get('/w3c-vcs')
  public async getW3cCredentials(
    @Request() request: Req,
    @Query('q') q?: string,
    @Query('page') page?: number,
    @Query('pageSize') pageSize?: number,
    @Query('credentialType') credentialType?: string,
    @Query('types') types?: string,
  ) {
    return await holderService.getW3cCredentials(request, { q, page, pageSize, credentialType, types })
  }

  /**
   * Decode mso mdoc credential in wallet
   */
  @Post('/mdoc-vcs/decode')
  public async decodeMdocCredential(
    @Request() request: Req,
    @Body()
    body: {
      base64Url: string
    },
  ) {
    return await holderService.decodeMdocCredential(request, body)
  }

  /**
   * Resolve a credential offer
   */
  @Post('resolve-credential-offer')
  public async resolveCredOffer(@Request() request: Req, @Body() body: ResolveCredentialOfferBody) {
    return await holderService.resolveCredentialOffer(request, body)
  }

  //   /**
  //    * Initiate an OID4VCI authorization request
  //    */
  @Post('authorization-request')
  public async requestAuthorizationForCredential(
    @Request() request: Req,
    @Body() body: AuthorizeRequestCredentialOffer,
  ) {
    return await holderService.requestAuthorizationForCredential(request, body)
  }

  /**
   * Initiates a token request, then requests credentials from issuer
   */
  @Post('request-credential')
  public async requestCredential(@Request() request: Req, @Body() body: RequestCredentialBody) {
    return await holderService.requestCredential(request, body)
  }

  /**
   * Store a credential received from outside OID4VCI and DIDComm, so it can be presented over OID4VP. Accepts a compact
   * SD-JWT VC, a W3C VCDM 1.1 JWT credential or a W3C JSON-LD credential. The credential is verified first, and
   * rejected when it is invalid, expired, revoked, or bound to a holder key that is not in this wallet.
   */
  @Post('import-credential')
  public async importCredential(
    @Request() request: Req,
    @Body() body: ImportCredentialBody,
  ): Promise<ImportCredentialResponse> {
    return await credentialImportService.importCredential(request, body)
  }

  /**
   * Resolve a proof request
   */
  @Post('resolve-proof-request')
  public async resolveProofRequest(@Request() request: Req, @Body() body: ResolveProofRequest) {
    return await holderService.resolveProofRequest(request, body)
  }

  /**
   * Accept a proof request. Without `selectedCredentials` the agent picks a matching credential for each query; with it,
   * the chosen credentials are presented. `verifierResponse` is the verifier's response body, e.g. its `error` and
   * `error_description` when it rejects the presentation.
   */
  @Post('accept-proof-request')
  public async acceptProofRequest(@Request() request: Req, @Body() body: AcceptProofRequest) {
    return await holderService.acceptPresentationRequest(request, body)
  }

  @Post('decode-sdjwt')
  public async decodeSdJwt(@Request() request: Req, @Body() body: { jwt: string }) {
    return await holderService.decodeSdJwt(request, body)
  }

  @Delete('credential')
  public async delete(@Request() agentReq: Req, @Body() body: DeleteCredentialBody) {
    return await holderService.deleteCredential(agentReq, body)
  }
}
