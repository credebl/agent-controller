import type { RestAgentModules } from '../../../cliAgent'
import type { SchemaId } from '../../examples'
import type { CredentialDefinitionId } from '../../examples'
import type {
  CredentialDefinitionStates,
  GetCredentialDefinitionReturn,
  RegisterCredentialDefinitionReturn,
} from '../../types'
import type { Request as Req } from 'express'

import { getUnqualifiedCredentialDefinitionId, parseIndyCredentialDefinitionId } from '@credo-ts/anoncreds'
import { Agent } from '@credo-ts/core'
import { Body, Controller, Example, Get, Path, Post, Route, Tags, Security, Response, Request } from '@tsoa/runtime'
import { injectable } from 'tsyringe'

import { CredentialEnum, EndorserMode, SchemaError, SCOPES } from '../../../enums'
import ErrorHandlingService from '../../../errorHandlingService'
import { ENDORSER_DID_NOT_PRESENT } from '../../../errorMessages'
import { BadRequestError, InternalServerError, NotFoundError } from '../../../errors/errors'
import { assertAnonCredsIdentifiersServed } from '../../../utils/indyLedgerGuard'
import { CredentialDefinitionExample } from '../../examples'

@Tags('Anoncreds - Credential Definitions')
@Route('/anoncreds/credential-definitions')
@Security('jwt', [SCOPES.TENANT_AGENT, SCOPES.DEDICATED_AGENT])
@injectable()
export class CredentialDefinitionController extends Controller {
  /**
   * Retrieve credential definition by credential definition id
   *
   * @param credentialDefinitionId
   * @returns CredDef
   */
  @Example(CredentialDefinitionExample)
  @Response(501, 'Indy ledger is not configured')
  @Get('/:credentialDefinitionId')
  public async getCredentialDefinitionById(
    @Request() request: Req,
    @Path('credentialDefinitionId') credentialDefinitionId: CredentialDefinitionId,
  ): Promise<GetCredentialDefinitionReturn> {
    try {
      assertAnonCredsIdentifiersServed(request.agent, [credentialDefinitionId])
      const credentialDefinitionResult =
        await request.agent.modules.anoncreds.getCredentialDefinition(credentialDefinitionId)

      if (credentialDefinitionResult.resolutionMetadata?.error === SchemaError.NotFound) {
        throw new NotFoundError(credentialDefinitionResult.resolutionMetadata.message)
      }
      const error = credentialDefinitionResult.resolutionMetadata?.error

      if (error === 'invalid' || error === SchemaError.UnSupportedAnonCredsMethod) {
        throw new BadRequestError(credentialDefinitionResult.resolutionMetadata.message)
      }

      if (error !== undefined || credentialDefinitionResult.credentialDefinition === undefined) {
        throw new InternalServerError(credentialDefinitionResult.resolutionMetadata.message)
      }

      return credentialDefinitionResult
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Creates a new credential definition.
   *
   * @param credentialDefinitionRequest
   * @returns CredDef
   */
  @Example(CredentialDefinitionExample)
  @Response(200, 'Action required')
  @Response(202, 'Wait for action to complete')
  @Response(501, 'Indy ledger is not configured')
  @Post('/')
  public async createCredentialDefinition(
    @Request() request: Req,
    @Body()
    credentialDefinitionRequest: {
      issuerId: string
      schemaId: SchemaId
      tag: string
      endorse?: boolean
      endorserDid?: string
    },
  ): Promise<RegisterCredentialDefinitionReturn | CredentialDefinitionStates> {
    try {
      // Checked before Credo creates the credential definition keys: the issuer id picks the registry that publishes
      // it and the schema id the one the schema is read from.
      assertAnonCredsIdentifiersServed(request.agent, [
        credentialDefinitionRequest.issuerId,
        credentialDefinitionRequest.schemaId,
      ])
      const { issuerId, schemaId, tag, endorse, endorserDid } = credentialDefinitionRequest
      credentialDefinitionRequest.endorse = credentialDefinitionRequest.endorse
        ? credentialDefinitionRequest.endorse
        : false
      const credDef = {
        issuerId,
        schemaId,
        tag,
        type: 'CL',
      }
      const credentialDefinitionPayload = {
        credentialDefinition: credDef,
        options: {
          endorserMode: '',
          endorserDid: '',
          supportRevocation: false,
        },
      }
      if (!endorse) {
        credentialDefinitionPayload.options.endorserMode = EndorserMode.Internal
        credentialDefinitionPayload.options.endorserDid = issuerId
      } else {
        if (!endorserDid) {
          throw new BadRequestError(ENDORSER_DID_NOT_PRESENT)
        }
        credentialDefinitionPayload.options.endorserMode = EndorserMode.External
        credentialDefinitionPayload.options.endorserDid = endorserDid ? endorserDid : ''
      }

      const registerCredentialDefinitionResult =
        await request.agent.modules.anoncreds.registerCredentialDefinition(credentialDefinitionPayload)

      if (registerCredentialDefinitionResult.credentialDefinitionState.state === CredentialEnum.Failed) {
        const failureReason =
          registerCredentialDefinitionResult.credentialDefinitionState?.reason ??
          'Failed to register credential definition on ledger'
        throw new InternalServerError(failureReason)
      }

      if (registerCredentialDefinitionResult.credentialDefinitionState.state === CredentialEnum.Wait) {
        // The request has been accepted for processing, but the processing has not been completed.
        this.setStatus(202)
        return registerCredentialDefinitionResult
      }

      if (registerCredentialDefinitionResult.credentialDefinitionState.state === CredentialEnum.Action) {
        return registerCredentialDefinitionResult
      }

      // TODO: Return uniform response for both Internally and Externally endorsed Schemas
      if (!endorse) {
        const indyCredDefId = parseIndyCredentialDefinitionId(
          registerCredentialDefinitionResult.credentialDefinitionState.credentialDefinitionId as string,
        )
        const getCredentialDefinitionId = await getUnqualifiedCredentialDefinitionId(
          indyCredDefId.namespaceIdentifier,
          indyCredDefId.schemaSeqNo,
          indyCredDefId.tag,
        )
        registerCredentialDefinitionResult.credentialDefinitionState.credentialDefinitionId = getCredentialDefinitionId
        return registerCredentialDefinitionResult.credentialDefinitionState
      }
      return registerCredentialDefinitionResult
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }
}
