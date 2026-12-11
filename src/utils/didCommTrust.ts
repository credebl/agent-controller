import type { AgentContext } from '@credo-ts/core'

import {
  DidCommDataIntegrityCredentialFormatService,
  DidCommJsonLdCredentialFormatService,
  DidCommW3cV2SdJwtCredentialFormatService,
} from '@credo-ts/didcomm'

import { runInHolderReceiptContext } from './holderReceiptContext'
import { annotateDidCommCredentialExchange } from './issuerTrust'

type ProcessCredentialOptions = { credentialExchangeRecord: { credentials?: Array<{ credentialRecordId?: string }> } }

interface CredentialFormatServicePrototype {
  processCredential: (agentContext: AgentContext, options: ProcessCredentialOptions) => Promise<void>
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
}

function patchFormatService(prototype: CredentialFormatServicePrototype): void {
  const original = prototype.processCredential
  if (typeof original !== 'function') return

  prototype.processCredential = async function (agentContext, options) {
    return runInHolderReceiptContext(async () => {
      await original.call(this, agentContext, options)
      await annotateDidCommCredentialExchange(agentContext, options.credentialExchangeRecord)
    })
  }
}
