import type { AgentContext, JsonObject } from '@credo-ts/core'

import { Ed25519Signature2018, Ed25519Signature2020, asArray, parseDid, purposes, vcLibraries } from '@credo-ts/core'

import { CREDENTIALS_V2_CONTEXT_URL, DEFAULT_V2_PROOF_TYPE } from './constants'
import { getDraftInlineContext } from './contexts'
import {
  findUndefinedTerms,
  resolveDocumentLoader,
  verifyWithV2Contexts,
  withInlineContexts,
  type JsonLdDocumentLoader,
} from './documentLoader'
import { createKmsKeyPairClass } from './kmsKeyPair'
import { resolveSigningKey } from './signV2Credential'

const SUITE_CLASSES: Record<string, any> = { Ed25519Signature2018, Ed25519Signature2020 }

export function isVcdm2Presentation(presentation: unknown): presentation is JsonObject {
  if (!presentation || typeof presentation !== 'object') return false
  return asArray((presentation as { '@context'?: unknown })['@context'])[0] === CREDENTIALS_V2_CONTEXT_URL
}

/** Expanded `@type` IRIs of a JSON-LD credential, as used for DCQL `ldp_vc` `type_values`. */
export async function getExpandedTypes(agentContext: AgentContext, credential: JsonObject): Promise<string[]> {
  const documentLoader = withInlineContexts(resolveDocumentLoader(agentContext))
  const expanded = await vcLibraries.jsonld.expand(credential, { documentLoader })
  return asArray((expanded as Array<{ '@type'?: unknown }>)[0]?.['@type']) as string[]
}

export interface SignV2PresentationOptions {
  credentials: JsonObject[]
  /** Verification method of the holder, which signs the presentation. */
  verificationMethod: string
  challenge: string
  domain?: string
}

/** Signs a VCDM 2.0 JSON-LD verifiable presentation (`ldp_vp`) with an authentication proof. */
export async function signV2Presentation(
  agentContext: AgentContext,
  options: SignV2PresentationOptions,
): Promise<JsonObject> {
  const baseLoader = resolveDocumentLoader(agentContext)
  let documentLoader = withInlineContexts(baseLoader)
  const WalletKeyPair = createKmsKeyPairClass(agentContext)
  const signingKey = await resolveSigningKey(agentContext, options.verificationMethod, documentLoader)
  const holder = parseDid(options.verificationMethod).did

  const keyPair = new WalletKeyPair({ controller: holder, id: options.verificationMethod, publicJwk: signingKey })
  const suite = new SUITE_CLASSES[DEFAULT_V2_PROOF_TYPE]({
    key: keyPair,
    LDKeyClass: WalletKeyPair,
    proof: { verificationMethod: options.verificationMethod },
    useNativeCanonize: false,
    date: new Date().toISOString(),
  })

  const presentation = {
    '@context': [CREDENTIALS_V2_CONTEXT_URL],
    type: ['VerifiablePresentation'],
    holder,
    verifiableCredential: options.credentials,
  }
  // A credential signed with the draft context may carry terms only that one covers.
  if (await findUndefinedTerms(presentation, documentLoader)) {
    documentLoader = withInlineContexts(baseLoader, getDraftInlineContext)
  }

  return (await vcLibraries.vc.signPresentation({
    presentation,
    suite,
    challenge: options.challenge,
    domain: options.domain,
    documentLoader,
    purpose: new purposes.AuthenticationProofPurpose({ challenge: options.challenge, domain: options.domain }),
  })) as JsonObject
}

export interface VerifyV2PresentationOptions {
  presentation: JsonObject
  challenge: string
  domain?: string
}

function suitesForProofs(proofs: unknown, WalletKeyPair: any): any[] {
  return asArray(proofs).map((proof) => {
    const { type, verificationMethod, created } = proof as Record<string, string>
    const SuiteClass = SUITE_CLASSES[type]
    if (!SuiteClass) throw new Error(`Unsupported VCDM 2.0 proof type '${type}'`)
    return new SuiteClass({
      LDKeyClass: WalletKeyPair,
      proof: { verificationMethod },
      date: created,
      useNativeCanonize: false,
    })
  })
}

/**
 * Verifies a VCDM 2.0 JSON-LD presentation: the holder's authentication proof (challenge and domain) and the proofs
 * of the credentials it carries. Also requires the holder to be the subject of every credential.
 */
export async function verifyV2Presentation(
  agentContext: AgentContext,
  options: VerifyV2PresentationOptions,
): Promise<{ isValid: boolean; error?: Error }> {
  try {
    const WalletKeyPair = createKmsKeyPairClass(agentContext)
    const { presentation } = options
    const credentials = asArray(presentation.verifiableCredential) as JsonObject[]

    const verify = async (documentLoader: JsonLdDocumentLoader): Promise<{ isValid: boolean; error?: Error }> => {
      const result = await vcLibraries.vc.verify({
        presentation,
        suite: [
          ...suitesForProofs(presentation.proof, WalletKeyPair),
          ...credentials.flatMap((credential) => suitesForProofs(credential.proof, WalletKeyPair)),
        ],
        challenge: options.challenge,
        domain: options.domain,
        documentLoader,
        checkStatus: () => ({ verified: true }),
      })
      return { isValid: result.verified, error: result.error }
    }
    const result = await verifyWithV2Contexts(presentation, resolveDocumentLoader(agentContext), verify)
    if (!result.isValid) return { isValid: false, error: result.error ?? new Error('Presentation proof is invalid') }

    const holders = new Set(
      asArray(presentation.proof).map((proof) => parseDid((proof as Record<string, string>).verificationMethod).did),
    )
    for (const credential of credentials) {
      const subjectIds = asArray(credential.credentialSubject)
        .map((subject) => (subject as { id?: string } | undefined)?.id)
        .filter((id): id is string => typeof id === 'string')
      if (subjectIds.length > 0 && !subjectIds.some((id) => holders.has(parseDid(id).did))) {
        return {
          isValid: false,
          error: new Error(
            'Presentation does not authenticate the credentialSubject of one or more included credentials',
          ),
        }
      }
    }
    return { isValid: true }
  } catch (error) {
    return { isValid: false, error: error as Error }
  }
}
