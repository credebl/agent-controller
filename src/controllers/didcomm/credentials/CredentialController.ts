import type { PeerDidNumAlgo2CreateOptions } from '@credo-ts/core'

import { W3cCredentialService, createPeerDidDocumentFromServices, parseDid, PeerDidNumAlgo } from '@credo-ts/core'
import {
  DidCommCredentialExchangeRecordProps,
  CredentialProtocolVersionType,
  DidCommCredentialState,
  DidCommCredentialRole,
  DidCommRouting,
} from '@credo-ts/didcomm'
import {
  Body,
  Controller,
  Delete,
  Get,
  Path,
  Post,
  Route,
  Tags,
  Example,
  Query,
  Security,
  Request,
} from '@tsoa/runtime'
import { Request as Req } from 'express'
import { injectable } from 'tsyringe'

import { SCOPES } from '../../../enums'
import ErrorHandlingService from '../../../errorHandlingService'
import { ForbiddenError } from '../../../errors/errors'
import { PurgeRecordType } from '../../../purge/PurgeTypes'
import { SchedulePurge } from '../../../purge/decorators/SchedulePurge'
import { AgentType } from '../../../types'
import { acceptCredentialExchangeIssuerTrust, getCredentialExchangeIssuerTrust } from '../../../utils/issuerTrust'
import { checkAndCreateBitstringStatusList, revokeBitstringInStatusList } from '../../../utils/statusListService'
import { CredentialExchangeRecordExample, RecordId } from '../../examples'
import {
  AcceptCredentialRequestOptions,
  ProposeCredentialOptions,
  AcceptCredentialProposalOptions,
  CredentialOfferOptions,
  CreateOfferOptions,
  AcceptCredential,
  CreateOfferOobOptions,
  RevokeBitstringCredentialOptions,
  ThreadId,
} from '../../types'
import { OutOfBandController } from '../outofband/OutOfBandController'

const BITSTRING_STATUS_LIST_ENTRY_TYPE = 'BitstringStatusListEntry'

@Tags('DIDComm - Credentials')
@Security('jwt', [SCOPES.TENANT_AGENT, SCOPES.DEDICATED_AGENT])
@Route('/didcomm/credentials')
@injectable()
export class CredentialController extends Controller {
  private outOfBandController: OutOfBandController

  public constructor(outOfBandController: OutOfBandController) {
    super()
    this.outOfBandController = outOfBandController
  }

  /**
   * Retrieve all credential exchange records
   *
   * @returns CredentialExchangeRecord[]
   */
  @Example<DidCommCredentialExchangeRecordProps[]>([CredentialExchangeRecordExample])
  @Get('/')
  public async getAllCredentials(
    @Request() request: Req,
    @Query('threadId') threadId?: ThreadId,
    @Query('parentThreadId') parentThreadId?: ThreadId,
    @Query('connectionId') connectionId?: RecordId,
    @Query('state') state?: DidCommCredentialState,
    @Query('role') role?: DidCommCredentialRole,
  ) {
    try {
      const credentials = await request.agent.modules.didcomm.credentials.findAllByQuery({
        connectionId,
        threadId,
        state,
        parentThreadId,
        role,
      })

      return await Promise.all(
        credentials.map(async (credential) => {
          const json = credential.toJSON()
          const issuerTrust = await getCredentialExchangeIssuerTrust(request.agent.context, credential)
          return issuerTrust ? { ...json, ...issuerTrust } : json
        }),
      )
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  // TODO: Fix W3cCredentialRecordExample from example
  // @Example<W3cCredentialRecordOptions[]>([W3cCredentialRecordExample])
  @Get('/w3c')
  public async getAllW3c(@Request() request: Req) {
    try {
      const w3cCredentialService = await request.agent.dependencyManager.resolve(W3cCredentialService)
      const w3cCredentialRecords = await w3cCredentialService.getAllCredentialRecords(request.agent.context)
      return w3cCredentialRecords
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  // TODO: Fix W3cCredentialRecordExample from example
  // @Example<W3cCredentialRecordOptions[]>([W3cCredentialRecordExample])
  @Get('/w3c/:id')
  public async getW3cById(@Request() request: Req, @Path('id') id: string) {
    try {
      const w3cCredentialService = await request.agent.dependencyManager.resolve(W3cCredentialService)
      const w3cRecord = await w3cCredentialService.getCredentialRecordById(request.agent.context, id)
      return w3cRecord
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Retrieve credential exchange record by credential record id
   *
   * @param credentialRecordId
   * @returns CredentialExchangeRecord
   */
  @Example<DidCommCredentialExchangeRecordProps>(CredentialExchangeRecordExample)
  @Get('/:credentialRecordId')
  public async getCredentialById(@Request() request: Req, @Path('credentialRecordId') credentialRecordId: RecordId) {
    try {
      const credential = await request.agent.modules.didcomm.credentials.getById(credentialRecordId)
      const json = credential.toJSON()
      const issuerTrust = await getCredentialExchangeIssuerTrust(request.agent.context, credential)
      return issuerTrust ? { ...json, ...issuerTrust } : json
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Accept a received credential whose issuer is not trusted (or could not be checked). Until it is accepted, the
   * credential is kept out of automatic presentation selection. Reject it with `DELETE /:credentialRecordId`.
   */
  @Post('/:credentialRecordId/accept-trust')
  public async acceptIssuerTrust(@Request() request: Req, @Path('credentialRecordId') credentialRecordId: RecordId) {
    try {
      const credential = await request.agent.modules.didcomm.credentials.getById(credentialRecordId)
      const issuerTrust = await acceptCredentialExchangeIssuerTrust(request.agent.context, credential)
      const json = credential.toJSON()
      return issuerTrust ? { ...json, ...issuerTrust } : json
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Reject a received credential: delete the credential exchange record and the credentials it stored.
   */
  @Delete('/:credentialRecordId')
  public async deleteCredential(@Request() request: Req, @Path('credentialRecordId') credentialRecordId: RecordId) {
    try {
      await request.agent.modules.didcomm.credentials.deleteById(credentialRecordId)
      return { deleted: true }
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Initiate a new credential exchange as holder by sending a propose credential message
   * to the connection with a specified connection id.
   *
   * @param options
   * @returns CredentialExchangeRecord
   */
  @Example<DidCommCredentialExchangeRecordProps>(CredentialExchangeRecordExample)
  @Post('/propose-credential')
  public async proposeCredential(@Request() request: Req, @Body() proposeCredentialOptions: ProposeCredentialOptions) {
    try {
      const credential = await request.agent.modules.didcomm.credentials.proposeCredential(proposeCredentialOptions)
      return credential
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Accept a credential proposal as issuer by sending an accept proposal message
   * to the connection associated with the credential exchange record.
   *
   * @param credentialRecordId credential identifier
   * @param options
   * @returns CredentialExchangeRecord
   */
  @Example<DidCommCredentialExchangeRecordProps>(CredentialExchangeRecordExample)
  @Post('/accept-proposal')
  public async acceptProposal(
    @Request() request: Req,
    @Body() acceptCredentialProposal: AcceptCredentialProposalOptions,
  ) {
    try {
      const credential = await request.agent.modules.didcomm.credentials.acceptProposal(acceptCredentialProposal)

      return credential
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Initiate a new credential exchange as issuer by creating a credential offer
   * without specifying a connection id
   *
   * @param options
   * @returns AgentMessage, CredentialExchangeRecord
   */
  @Example<DidCommCredentialExchangeRecordProps>(CredentialExchangeRecordExample)
  @Post('/create-offer')
  @SchedulePurge(PurgeRecordType.DIDCOMM_CREDENTIAL, (r) => (r as any)?.id)
  public async createOffer(@Request() request: Req, @Body() createOfferOptions: CreateOfferOptions) {
    try {
      await this.ensureBitstringStatusLists(request.agent as any, createOfferOptions.credentialFormats)
      const offer = await request.agent.modules.didcomm.credentials.offerCredential(createOfferOptions)
      return offer
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  @Post('/create-offer-oob')
  @SchedulePurge(PurgeRecordType.DIDCOMM_CREDENTIAL, (r) => (r as any)?.credentialExchangeRecordId)
  public async createOfferOob(@Request() request: Req, @Body() outOfBandOption: CreateOfferOobOptions) {
    try {
      let invitationDid: string | undefined
      let routing: DidCommRouting
      await this.ensureLinkSecretExists(request.agent)

      if (outOfBandOption?.invitationDid) {
        invitationDid = outOfBandOption?.invitationDid
      } else {
        routing = await request.agent.modules.didcomm.mediationRecipient.getRouting({})
        const { didDocument, keys } = createPeerDidDocumentFromServices(
          [
            {
              id: 'didcomm',
              recipientKeys: [routing.recipientKey],
              routingKeys: routing.routingKeys,
              serviceEndpoint: routing.endpoints[0],
            },
          ],
          true,
        )
        const did = await request.agent.dids.create<PeerDidNumAlgo2CreateOptions>({
          didDocument,
          method: 'peer',
          options: {
            keys,
            numAlgo: PeerDidNumAlgo.MultipleInceptionKeyWithoutDoc,
          },
        })
        invitationDid = did.didState.did
      }

      await this.ensureBitstringStatusLists(request.agent as any, outOfBandOption.credentialFormats)

      const offerOob = await request.agent.modules.didcomm.credentials.createOffer({
        protocolVersion: outOfBandOption.protocolVersion as CredentialProtocolVersionType<[]>,
        credentialFormats: outOfBandOption.credentialFormats,
        autoAcceptCredential: outOfBandOption.autoAcceptCredential,
        comment: outOfBandOption.comment,
      })

      const credentialMessage = offerOob.message
      const outOfBandRecord = await request.agent.modules.didcomm.oob.createInvitation({
        label: outOfBandOption.label,
        messages: [credentialMessage],
        autoAcceptConnection: true,
        imageUrl: outOfBandOption?.imageUrl,
        goalCode: outOfBandOption?.goalCode,
        invitationDid,
      })
      return {
        invitationUrl: outOfBandRecord.outOfBandInvitation.toUrl({
          domain: request.agent.modules.didcomm.config.endpoints[0],
        }),
        invitation: outOfBandRecord.outOfBandInvitation.toJSON({
          useDidSovPrefixWhereAllowed: request.agent.modules.didcomm.config.useDidSovPrefixWhereAllowed,
        }),
        outOfBandRecord: outOfBandRecord.toJSON(),
        outOfBandRecordId: outOfBandRecord.id,
        credentialExchangeRecordId: offerOob.credentialExchangeRecord.id,
        credentialRequestThId: offerOob.credentialExchangeRecord.threadId,
        invitationDid,
      }
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Accept a credential offer as holder by sending an accept offer message
   * to the connection associated with the credential exchange record.
   *
   * @param credentialRecordId credential identifier
   * @param options
   * @returns CredentialExchangeRecord
   */
  @Example<DidCommCredentialExchangeRecordProps>(CredentialExchangeRecordExample)
  @Post('/accept-offer')
  public async acceptOffer(@Request() request: Req, @Body() acceptCredentialOfferOptions: CredentialOfferOptions) {
    try {
      await this.ensureLinkSecretExists(request.agent)
      const acceptOffer = await request.agent.modules.didcomm.credentials.acceptOffer(acceptCredentialOfferOptions)
      return acceptOffer
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Accept a credential request as issuer by sending an accept request message
   * to the connection associated with the credential exchange record.
   *
   * @param credentialRecordId credential identifier
   * @param options
   * @returns CredentialExchangeRecord
   */
  @Example<DidCommCredentialExchangeRecordProps>(CredentialExchangeRecordExample)
  @Post('/accept-request')
  public async acceptRequest(
    @Request() request: Req,
    @Body() acceptCredentialRequestOptions: AcceptCredentialRequestOptions,
  ) {
    try {
      const credential = await request.agent.modules.didcomm.credentials.acceptRequest(acceptCredentialRequestOptions)
      return credential
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Accept a credential as holder by sending an accept credential message
   * to the connection associated with the credential exchange record.
   *
   * @param options
   * @returns CredentialExchangeRecord
   */
  @Example<DidCommCredentialExchangeRecordProps>(CredentialExchangeRecordExample)
  @Post('/accept-credential')
  public async acceptCredential(@Request() request: Req, @Body() acceptCredential: AcceptCredential) {
    try {
      const credential = await request.agent.modules.didcomm.credentials.acceptCredential(acceptCredential)
      return credential
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Return credentialRecord
   *
   * @param credentialRecordId
   * @returns credentialRecord
   */
  @Get('/:credentialRecordId/form-data')
  public async credentialFormData(@Request() request: Req, @Path('credentialRecordId') credentialRecordId: string) {
    try {
      const credentialDetails = await request.agent.modules.didcomm.credentials.getFormatData(credentialRecordId)
      const credential = await request.agent.modules.didcomm.credentials.getById(credentialRecordId)
      const issuerTrust = await getCredentialExchangeIssuerTrust(request.agent.context, credential)
      return issuerTrust ? { ...credentialDetails, ...issuerTrust } : credentialDetails
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  @Post('/revoke')
  public async revokeBitstringCredential(
    @Request() request: Req,
    @Body() revokeOptions: RevokeBitstringCredentialOptions,
  ) {
    try {
      await this.assertIssuerDidOwnership(request, revokeOptions.issuerDid)
      await revokeBitstringInStatusList(
        request.agent as any,
        revokeOptions.listId,
        revokeOptions.index,
        revokeOptions.issuerDid,
      )
      return { revoked: true, listId: revokeOptions.listId, index: revokeOptions.index }
    } catch (error) {
      throw ErrorHandlingService.handle(error)
    }
  }

  /**
   * Ensure the authenticated wallet controls the DID that will sign the status-list update.
   */
  private async assertIssuerDidOwnership(request: Req, issuerDid: string): Promise<void> {
    let did: string
    try {
      did = parseDid(issuerDid).did
    } catch {
      throw new ForbiddenError(`Caller does not control issuer DID ${issuerDid}`)
    }

    const [ownedDid] = await request.agent.dids.getCreatedDids({ did })
    if (!ownedDid) {
      throw new ForbiddenError(`Caller does not control issuer DID ${issuerDid}`)
    }
  }

  private async ensureBitstringStatusLists(agent: AgentType, credentialFormats: unknown): Promise<void> {
    const seen = new WeakSet<object>()

    const visit = async (value: unknown): Promise<void> => {
      if (!value || 'object' !== typeof value) {
        return
      }
      if (seen.has(value as object)) {
        return
      }
      seen.add(value as object)

      if (Array.isArray(value)) {
        await Promise.all(value.map((item) => visit(item)))
        return
      }

      const record = value as Record<string, unknown>
      const issuer = record.issuer
      const issuerDid = 'string' === typeof issuer ? issuer : (issuer as Record<string, unknown> | undefined)?.id
      const statuses = Array.isArray(record.credentialStatus) ? record.credentialStatus : [record.credentialStatus]

      for (const item of statuses) {
        const status = item as Record<string, unknown> | undefined
        const statusTypes = Array.isArray(status?.type) ? status.type : [status?.type]
        if (
          status &&
          statusTypes.includes(BITSTRING_STATUS_LIST_ENTRY_TYPE) &&
          'string' === typeof status.statusListCredential
        ) {
          const statusListUri = status.statusListCredential
          const parts = statusListUri.split('/').filter(Boolean)
          const listId = parts[parts.length - 1]
          if (listId && 'string' === typeof issuerDid) {
            await checkAndCreateBitstringStatusList(agent as any, listId, issuerDid)
          }
        }
      }

      await Promise.all(Object.values(record).map((child) => visit(child)))
    }

    await visit(credentialFormats)
  }

  private async ensureLinkSecretExists(agent: AgentType): Promise<void> {
    const linkSecretIds = await agent.modules.anoncreds.getLinkSecretIds()
    if (linkSecretIds.length === 0) {
      await agent.modules.anoncreds.createLinkSecret()
    }
  }
}
