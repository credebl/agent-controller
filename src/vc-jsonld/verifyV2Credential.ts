import type { AgentContext, JsonObject } from '@credo-ts/core'

import {
  Ed25519Signature2018,
  Ed25519Signature2020,
  W3cV2CredentialService,
  W3cV2DataIntegrityVerifiableCredential,
  asArray,
  vcLibraries,
} from '@credo-ts/core'

import { SUPPORTED_V2_PROOF_TYPES } from './constants'
import { resolveDocumentLoader, withInlineContexts, type JsonLdDocumentLoader } from './documentLoader'
import { createKmsKeyPairClass } from './kmsKeyPair'
import { hasDataIntegrityProof } from './ldpV2Record'

const SUITE_CLASSES: Record<string, any> = {
  Ed25519Signature2018,
  Ed25519Signature2020,
}

export interface VerifyV2CredentialOptions {
  credential: JsonObject
  proofPurpose?: any
  /**
   * Custom credential-status checker. Defaults to a no-op that always passes
   * (Bitstring Status List verification is handled separately by the platform).
   */
  checkStatus?: (options: { credential: JsonObject }) => { verified: boolean; error?: Error }
  documentLoader?: JsonLdDocumentLoader
}

export interface VerifyV2CredentialResult {
  isValid: boolean
  error?: Error
  validations: Record<string, unknown>
}

function getSuiteClass(proofType: string): any {
  const SuiteClass = SUITE_CLASSES[proofType]
  if (!SuiteClass) {
    throw new Error(`Unsupported VCDM 2.0 proof type '${proofType}'. Supported: ${SUPPORTED_V2_PROOF_TYPES.join(', ')}`)
  }
  return SuiteClass
}

/**
 * Verifies a VCDM 2.0 (`ldp_vc`) JSON-LD credential signature using Credo's
 * low-level Data Integrity primitives. A `DataIntegrityProof` (`eddsa-jcs-2022`) is verified by Credo itself.
 */
export async function verifyV2Credential(
  agentContext: AgentContext,
  options: VerifyV2CredentialOptions,
): Promise<VerifyV2CredentialResult> {
  if (hasDataIntegrityProof(options.credential)) {
    try {
      const service = agentContext.dependencyManager.resolve(W3cV2CredentialService)
      const result = await service.verifyCredential(agentContext, {
        credential: W3cV2DataIntegrityVerifiableCredential.fromObject(options.credential as never),
      })
      // Credo reports why a proof is invalid on the failed validation, not on the result
      const failed = Object.values(result.validations).find((validation) => validation && !validation.isValid)
      return {
        isValid: result.isValid,
        error: result.error ?? failed?.error,
        validations: { ...result.validations },
      }
    } catch (error) {
      // A malformed proof is an invalid credential, as it is for the legacy suites
      return { isValid: false, error: error as Error, validations: {} }
    }
  }

  const documentLoader = withInlineContexts(options.documentLoader ?? resolveDocumentLoader(agentContext))
  const WalletKeyPair = createKmsKeyPairClass(agentContext)

  const proofs = asArray((options.credential as { proof?: unknown }).proof) as Array<Record<string, unknown>>
  if (proofs.length === 0 || typeof proofs[0] !== 'object') {
    return { isValid: false, error: new Error('Credential has no proof to verify'), validations: {} }
  }

  const unsupported = proofs.find((proof) => !SUITE_CLASSES[proof.type as string])
  if (unsupported) {
    return {
      isValid: false,
      error: new Error(`Unsupported VCDM 2.0 proof type '${String(unsupported.type)}'`),
      validations: {},
    }
  }

  const suites = proofs.map((proof) => {
    const SuiteClass = getSuiteClass(proof.type as string)
    return new SuiteClass({
      LDKeyClass: WalletKeyPair,
      proof: { verificationMethod: proof.verificationMethod },
      date: proof.created,
      useNativeCanonize: false,
    })
  })

  const verifyOptions: Record<string, unknown> = {
    credential: options.credential,
    suite: suites,
    documentLoader,
    checkStatus: options.checkStatus ?? (() => ({ verified: true })),
  }
  if (options.proofPurpose) verifyOptions.purpose = options.proofPurpose

  const result = await vcLibraries.vc.verifyCredential(verifyOptions)
  const { verified: isValid, ...remainingResult } = result

  return {
    isValid,
    validations: { vcJs: { isValid, ...remainingResult } },
    error: result.error,
  }
}
