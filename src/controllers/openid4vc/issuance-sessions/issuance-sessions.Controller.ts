import type { OpenId4VcIssuanceSessionsCreateOffer, RevokeIssuanceSessionOptions } from '../types/issuer.types'
import type { Request as Req } from 'express'

import { OpenId4VcIssuanceSessionState } from '@credo-ts/openid4vc'
import { Body, Controller, Delete, Get, Path, Post, Put, Query, Request, Route, Tags, Security } from '@tsoa/runtime'
import { injectable } from 'tsyringe'

import { SCOPES } from '../../../enums'
import ErrorHandlingService from '../../../errorHandlingService'
import { PurgeRecordType } from '../../../purge/PurgeTypes'
import { SchedulePurge } from '../../../purge/decorators/SchedulePurge'

// import type { AgentWithRootOrTenant } from '../../types/agent'

import { issuanceSessionService } from './issuance-sessions.service'

/**
 * Controller for managing OpenID4VC issuance sessions.
 * Provides endpoints to create credential offers, retrieve issuance sessions,
 * update session metadata, and delete sessions.
 */
@Tags('oid4vc issuance sessions')
@Route('/openid4vc/issuance-sessions')
@Security('jwt', [SCOPES.TENANT_AGENT, SCOPES.DEDICATED_AGENT])
@injectable()
export class IssuanceSessionsController extends Controller {
  /**
   * Creates a credential offer with the specified credential configurations and authorization type.
   */
  @Post('/create-credential-offer')
  @SchedulePurge(PurgeRecordType.OID4VC_ISSUANCE, (r) => (r as any)?.issuanceSession?.id)
  public async createCredentialOffer(@Request() request: Req, @Body() options: OpenId4VcIssuanceSessionsCreateOffer) {
    try {
      return await issuanceSessionService.createCredentialOffer(options, request)
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Get issuance details by issuance SessionId
   */
  @Get('{issuanceSessionId}')
  public async getIssuanceSessionsById(@Request() request: Req, @Path('issuanceSessionId') issuanceSessionId: string) {
    try {
      return await issuanceSessionService.getIssuanceSessionsById(request, issuanceSessionId)
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Fetch all issuance sessions by query
   */
  @Get('/')
  public async getIssuanceSessionsByQuery(
    @Request() request: Req,
    @Query() cNonce?: string,
    @Query() publicIssuerId?: string,
    @Query() preAuthorizedCode?: string,
    @Query() state?: OpenId4VcIssuanceSessionState,
    @Query() credentialOfferUri?: string,
    @Query() authorizationCode?: string,
  ) {
    try {
      return await issuanceSessionService.getIssuanceSessionsByQuery(
        request,
        cNonce,
        publicIssuerId,
        preAuthorizedCode,
        state,
        credentialOfferUri,
        authorizationCode,
      )
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Update issuance session metadata by session ID
   */
  @Put('{issuanceSessionId}')
  public async updateSessionById(
    @Request() request: Req,
    @Path('issuanceSessionId') issuanceSessionId: string,
    @Body() metadata: Record<string, unknown>,
  ) {
    try {
      return await issuanceSessionService.updateSessionIssuanceMetadataById(request, issuanceSessionId, metadata)
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Delete issuance session by session ID
   */
  @Delete('{issuanceSessionId}')
  public async deleteIssuanceSessionById(
    @Request() request: Req,
    @Path('issuanceSessionId') issuanceSessionId: string,
  ) {
    try {
      await issuanceSessionService.deleteById(request, issuanceSessionId)
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Revoke credentials in an issuance session by session ID.
   * Without a body (or without `entries`) every credential of the session is revoked;
   * with `entries`, only the credentials matching the given (listId, index) pairs are revoked.
   */
  @Post('{issuanceSessionId}/revoke')
  public async revokeSessionById(
    @Request() request: Req,
    @Path('issuanceSessionId') issuanceSessionId: string,
    @Body() body?: RevokeIssuanceSessionOptions,
  ) {
    try {
      return await issuanceSessionService.revokeBySessionId(request, issuanceSessionId, body)
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }
}
