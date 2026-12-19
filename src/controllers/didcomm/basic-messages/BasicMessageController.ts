// import type { DidCommBasicMessageRecord, DidCommBasicMessageStorageProps } from '@credo-ts/didcomm'

// import type { Request as Req } from 'express'
// import { Body, Controller, Example, Get, Path, Post, Route, Tags, Security, Request } from '@tsoa/runtime'
// import { injectable } from 'tsyringe'

// import { SCOPES } from '../../../enums'
// import ErrorHandlingService from '../../../errorHandlingService'
// import type {RecordId} from '../../examples'
import { BasicMessageRecordExample } from '../../examples'

// @Tags('DIDComm - Basic Messages')
// @Route('/didcomm/basic-messages')
// @Security('jwt', [SCOPES.TENANT_AGENT, SCOPES.DEDICATED_AGENT])
// @injectable()
// export class BasicMessageController extends Controller {
//   /**
//    * Retrieve basic messages by connection id
//    *
//    * @param connectionId Connection identifier
//    * @returns DidCommBasicMessageRecord[]
//    */
//   @Example<DidCommBasicMessageStorageProps[]>([BasicMessageRecordExample])
//   @Get('/:connectionId')
//   public async getBasicMessages(
//     @Request() request: Req,
//     @Path('connectionId') connectionId: RecordId,
//   ): Promise<DidCommBasicMessageRecord[]> {
//     try {
//       const basicMessageRecords = await request.agent.modules.basicMessages.findAllByQuery({ connectionId })
//       this.setStatus(200)
//       return basicMessageRecords
//     } catch (error) {
//       throw ErrorHandlingService.handle(error)
//     }
//   }

//   /**
//    * Send a basic message to a connection
//    *
//    * @param connectionId Connection identifier
//    * @param content The content of the message
//    */
//   @Example<DidCommBasicMessageStorageProps>(BasicMessageRecordExample)
//   @Post('/:connectionId')
//   public async sendMessage(
//     @Request() request: Req,
//     @Path('connectionId') connectionId: RecordId,
//     @Body() body: Record<'content', string>,
//   ) {
//     try {
//       const basicMessageRecord = await request.agent.modules.basicMessages.sendMessage(connectionId, body.content)
//       this.setStatus(201)
//       return basicMessageRecord
//     } catch (error) {
//       throw ErrorHandlingService.handle(error)
//     }
//   }
// }
