import type { AgentContext } from '@credo-ts/core'

import { CredoError, DifPresentationExchangeService } from '@credo-ts/core'
import {
  DidCommDataIntegrityCredentialFormatService,
  DidCommDifPresentationExchangeProofFormatService,
  DidCommJsonLdCredentialFormatService,
  DidCommW3cV2SdJwtCredentialFormatService,
} from '@credo-ts/didcomm'

import { filterPendingIssuerCredentialsFromPex } from '../controllers/openid4vc/holder/proofRequestSelection'

import { runInHolderReceiptContext } from './holderReceiptContext'
import { annotateDidCommCredentialExchange, deleteCredentialExchangeRecords } from './issuerTrust'

type ProcessCredentialOptions = { credentialExchangeRecord: { credentials?: Array<{ credentialRecordId?: string }> } }

interface CredentialFormatServicePrototype {
  processCredential: (agentContext: AgentContext, options: ProcessCredentialOptions) => Promise<void>
}

interface PresentationFormatServiceOptions {
  requestAttachment: { getDataAsJson: () => { presentation_definition: unknown } }
  proofFormats?: {
    presentationExchange?: {
      credentials?: Record<string, unknown[]>
      [key: string]: unknown
    }
    [key: string]: unknown
  }
  [key: string]: unknown
}

interface PresentationFormatServicePrototype {
  acceptRequest: (agentContext: AgentContext, options: PresentationFormatServiceOptions) => Promise<unknown>
}

let installed = false

/**
 * Wraps the DIDComm credential format services that can store a DID-signed credential, so an untrusted issuer is
 * recorded on the stored credential instead of failing the exchange. The same wrapper annotates the stored records with
 * the trust decision the hook made while verifying them.
 */
export function installDidCommHolderTrustAnnotation(): void {
  if (installed) return
  installed = true

  for (const service of [
    DidCommJsonLdCredentialFormatService,
    DidCommDataIntegrityCredentialFormatService,
    DidCommW3cV2SdJwtCredentialFormatService,
  ]) {
    patchFormatService(service.prototype as unknown as CredentialFormatServicePrototype)
  }

  patchPresentationExchangeService()
}

/**
 * Credo's `autoAcceptProofs=always` path selects and presents credentials without going through the REST handler. Filter
 * pending credentials here too, so an untrusted credential that the holder has not accepted is never disclosed, while
 * trusted and accepted credentials keep working.
 */
function patchPresentationExchangeService(): void {
  const prototype =
    DidCommDifPresentationExchangeProofFormatService.prototype as unknown as PresentationFormatServicePrototype
  const original = prototype.acceptRequest
  if (typeof original !== 'function') return

  prototype.acceptRequest = async function (agentContext, options) {
    // An explicit selection (the REST accept flow) is already checked for pending credentials.
    if (options.proofFormats?.presentationExchange?.credentials) {
      return original.call(this, agentContext, options)
    }

    const presentationExchangeService = agentContext.dependencyManager.resolve(DifPresentationExchangeService)
    const { presentation_definition: presentationDefinition } = options.requestAttachment.getDataAsJson()
    const credentialsForRequest = await presentationExchangeService.getCredentialsForRequest(
      agentContext,
      presentationDefinition as never,
    )
    const filtered = filterPendingIssuerCredentialsFromPex(credentialsForRequest)
    if (filtered === credentialsForRequest) return original.call(this, agentContext, options)

    if (!filtered.areRequirementsSatisfied) {
      throw new CredoError(
        'The presentation request can only be satisfied with credentials from untrusted issuers. Accept them in the wallet before presenting.',
      )
    }

    const credentials = presentationExchangeService.selectCredentialsForRequest(filtered)
    return original.call(this, agentContext, {
      ...options,
      proofFormats: {
        ...(options.proofFormats ?? {}),
        presentationExchange: {
          ...(options.proofFormats?.presentationExchange ?? {}),
          credentials,
        },
      },
    })
  }
}

function patchFormatService(prototype: CredentialFormatServicePrototype): void {
  const original = prototype.processCredential
  if (typeof original !== 'function') return

  prototype.processCredential = async function (agentContext, options) {
    return runInHolderReceiptContext(async () => {
      await original.call(this, agentContext, options)
      try {
        await annotateDidCommCredentialExchange(agentContext, options.credentialExchangeRecord)
      } catch (error) {
        // The credential was saved before the trust decision could be recorded. Remove it instead of leaving an
        // untagged record that the presentation filters would treat as a legacy, presentable credential.
        await deleteCredentialExchangeRecords(agentContext, options.credentialExchangeRecord)
        throw error
      }
    })
  }
}
