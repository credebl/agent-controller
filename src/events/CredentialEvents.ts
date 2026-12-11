import type { RestMultiTenantAgentModules } from '../cliAgent'
import type { ServerConfig } from '../utils/ServerConfig'
import type { Agent } from '@credo-ts/core'
import type { DidCommCredentialStateChangedEvent } from '@credo-ts/didcomm'

import { DidCommCredentialEventTypes } from '@credo-ts/didcomm'

import { getCredentialExchangeIssuerTrust } from '../utils/issuerTrust'

import { sendWebSocketEvent } from './WebSocketEvents'
import { sendWebhookEvent } from './WebhookEvent'

export const credentialEvents = async (agent: Agent, config: ServerConfig) => {
  agent.events.on(
    DidCommCredentialEventTypes.DidCommCredentialStateChanged,
    async (event: DidCommCredentialStateChangedEvent) => {
      const record = event.payload.credentialExchangeRecord
      const tenantId =
        !event.metadata.contextCorrelationId || event.metadata.contextCorrelationId === 'default'
          ? event.metadata.contextCorrelationId
          : event.metadata.contextCorrelationId.split('tenant-')[1]

      const body: Record<string, unknown> = {
        ...record.toJSON(),
        ...event.metadata,
        contextCorrelationId: tenantId,
        outOfBandId: null,
        credentialData: null,
      }

      if (record?.connectionId) {
        let connectionRecord
        if (tenantId && tenantId !== 'default') {
          await (agent as Agent<RestMultiTenantAgentModules>).modules.tenants.withTenantAgent(
            { tenantId: body.contextCorrelationId as string },
            async (tenantAgent) => {
              connectionRecord = await tenantAgent.modules.didcomm.connections.findById(
                record.connectionId ? record.connectionId : '',
              )
            },
          )
        } else {
          connectionRecord = await agent.modules.didcomm.connections.findById(record.connectionId)
        }
        body.outOfBandId = connectionRecord?.outOfBandId
      }

      let formatData = null
      let issuerTrust: Awaited<ReturnType<typeof getCredentialExchangeIssuerTrust>> = undefined
      if (tenantId && tenantId !== 'default') {
        await (agent as Agent<RestMultiTenantAgentModules>).modules.tenants.withTenantAgent(
          { tenantId: body.contextCorrelationId as string },
          async (tenantAgent) => {
            formatData = await tenantAgent.modules.didcomm.credentials.getFormatData(record.id)
            issuerTrust = await getCredentialExchangeIssuerTrust(tenantAgent.context, record)
          },
        )
      } else {
        formatData = await agent.modules.didcomm.credentials.getFormatData(record.id)
        issuerTrust = await getCredentialExchangeIssuerTrust(agent.context, record)
      }

      body.credentialData = formatData
      if (issuerTrust) {
        body.issuerTrust = issuerTrust.issuerTrust
        body.issuerTrustAccepted = issuerTrust.issuerTrustAccepted
        body.issuerTrustPending = issuerTrust.issuerTrustPending
      }

      if (config.webhookUrl) {
        await sendWebhookEvent(config.webhookUrl + '/credentials', body, agent.config.logger)
      }

      if (config.socketServer) {
        // Always emit websocket event to clients (could be 0)
        sendWebSocketEvent(config.socketServer, {
          ...event,
          payload: {
            ...event.payload,
            credentialRecord: body,
          },
        })
      }
    },
  )
}
