import type { AgentContext, JsonObject, Logger } from '@credo-ts/core'

import { CredoError, InjectionSymbols, W3cCredentialService, W3cV2CredentialService } from '@credo-ts/core'
import { OpenId4VciHolderService } from '@credo-ts/openid4vc'
import { inject, injectable } from 'tsyringe'

import { verifyBitstringStatus } from '../utils/bitstringStatusVerifier'

import { CREDENTIALS_V2_CONTEXT_URL } from './constants'
import { createVcdm2CredentialRecord } from './vcdm2CredentialRecord'
import { verifyV2Credential } from './verifyV2Credential'

interface CredentialResponseLike {
  credentials?: unknown
  credential?: unknown
  notification_id?: string
}

interface HandleCredentialResponseOptions {
  format?: string
  verifyCredentialStatus?: boolean
  credentialConfigurationId?: string
  credentialConfiguration?: unknown
}

function extractCredentials(response: CredentialResponseLike): unknown[] | undefined {
  if (response.credentials) {
    if (!Array.isArray(response.credentials)) return undefined
    if (
      response.credentials.every(
        (credential) => typeof credential === 'object' && credential !== null && 'credential' in credential,
      )
    ) {
      return response.credentials.map((credential) => (credential as { credential: unknown }).credential)
    }
    return response.credentials
  }

  return response.credential ? [response.credential] : undefined
}

function isVcdm2Credential(credential: unknown): credential is JsonObject {
  if (typeof credential !== 'object' || credential === null) return false
  const value = credential as JsonObject
  const context = value['@context']
  const contexts = Array.isArray(context) ? context : [context]
  return contexts[0] === CREDENTIALS_V2_CONTEXT_URL || typeof value.validFrom === 'string'
}

@injectable()
export class Vcdm2OpenId4vciHolderService extends OpenId4VciHolderService {
  public constructor(
    @inject(InjectionSymbols.Logger) logger: Logger,
    w3cCredentialService: W3cCredentialService,
    w3cV2CredentialService: W3cV2CredentialService,
  ) {
    super(logger, w3cCredentialService, w3cV2CredentialService)
  }
}

const originalHandleCredentialResponse = (OpenId4VciHolderService.prototype as any).handleCredentialResponse

;(Vcdm2OpenId4vciHolderService.prototype as any).handleCredentialResponse = async function (
  agentContext: AgentContext,
  credentialResponse: CredentialResponseLike,
  options: HandleCredentialResponseOptions,
) {
  if (options.format !== 'ldp_vc') {
    return originalHandleCredentialResponse.call(this, agentContext, credentialResponse, options)
  }

  const credentials = extractCredentials(credentialResponse)
  if (!credentials) {
    throw new CredoError(`Credential response returned neither 'credentials' nor 'credential' parameter.`)
  }
  if (!credentials.every(isVcdm2Credential)) {
    return originalHandleCredentialResponse.call(this, agentContext, credentialResponse, options)
  }

  const results = await Promise.all(
    credentials.map(async (credential) => {
      const result = await verifyV2Credential(agentContext, { credential })

      if (options.verifyCredentialStatus) {
        const status = await verifyBitstringStatus(agentContext, credential)
        if (!status.verified || status.revoked) {
          throw new CredoError(
            `Failed to validate credential status: ${
              status.error ?? (status.revoked ? 'Credential is revoked' : 'Status verification failed')
            }`,
          )
        }
      }

      return { credential, result }
    }),
  )

  if (!results.every(({ result }) => result.isValid)) {
    const errors = results
      .map(({ result }) => result.error?.message)
      .filter(Boolean)
      .join(', ')
    throw new CredoError(`Failed to validate VCDM 2.0 ldp_vc credential, error = ${errors}`)
  }

  return {
    record: createVcdm2CredentialRecord(results.map(({ credential }) => credential)),
    notificationId: credentialResponse.notification_id,
    credentialConfigurationId: options.credentialConfigurationId,
    credentialConfiguration: options.credentialConfiguration,
  }
}
