import type { AgentContext, JsonObject } from '@credo-ts/core'

import {
  Ed25519Signature2018,
  Ed25519Signature2020,
  W3cDataIntegrityApi,
  asArray,
  parseDid,
  purposes,
  vcLibraries,
} from '@credo-ts/core'

import { BadRequestError } from '../errors/errors'

import { CREDENTIALS_V2_CONTEXT_URL, VCDM2_DATA_INTEGRITY_CRYPTOSUITE, legacyV2ProofTypeFor } from './constants'
import { resolveDocumentLoader, withInlineContexts } from './documentLoader'
import { createKmsKeyPairClass } from './kmsKeyPair'
import { hasDataIntegrityProof } from './ldpV2Record'
import { resolveSigningKey } from './signV2Credential'
import { verifyV2Credential } from './verifyV2Credential'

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

/**
 * Signs a VCDM 2.0 JSON-LD verifiable presentation (`ldp_vp`) with an authentication proof that can be verified with
 * the holder's verification method: the legacy suite of the same year for a 2018 or 2020 key, `eddsa-jcs-2022` for an
 * Ed25519 key of any other type. A key of another curve is refused.
 */
export async function signV2Presentation(
  agentContext: AgentContext,
  options: SignV2PresentationOptions,
): Promise<JsonObject> {
  const documentLoader = withInlineContexts(resolveDocumentLoader(agentContext))
  const { publicJwk, verificationMethodType } = await resolveSigningKey(
    agentContext,
    options.verificationMethod,
    documentLoader,
  )
  const holder = parseDid(options.verificationMethod).did
  const presentation = {
    '@context': [CREDENTIALS_V2_CONTEXT_URL],
    type: ['VerifiablePresentation'],
    holder,
    verifiableCredential: options.credentials,
  }

  const proofType = legacyV2ProofTypeFor(verificationMethodType)
  if (!proofType) {
    if ((publicJwk.toJson() as { crv?: string }).crv !== 'Ed25519') {
      throw new BadRequestError(
        `VCDM 2.0 ldp_vc credentials can only be presented with an Ed25519 holder key, but ${options.verificationMethod} is an ${publicJwk.jwkTypeHumanDescription}`,
      )
    }
    // Credo's own presentation signer refuses credentials with a legacy proof, so only its proof is used
    const { proof } = await agentContext.dependencyManager.resolve(W3cDataIntegrityApi).createProofOrThrow({
      unsecuredDocument: presentation,
      cryptosuite: VCDM2_DATA_INTEGRITY_CRYPTOSUITE,
      verificationMethod: options.verificationMethod,
      proofPurpose: 'authentication',
      challenge: options.challenge,
      domain: options.domain,
    })
    return { ...presentation, proof } as unknown as JsonObject
  }

  const WalletKeyPair = createKmsKeyPairClass(agentContext)
  const keyPair = new WalletKeyPair({ controller: holder, id: options.verificationMethod, publicJwk })
  const suite = new SUITE_CLASSES[proofType]({
    key: keyPair,
    LDKeyClass: WalletKeyPair,
    proof: { verificationMethod: options.verificationMethod },
    useNativeCanonize: false,
    date: new Date().toISOString(),
  })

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

type ProofResult = { signers: string[]; error?: undefined } | { signers?: undefined; error: Error }

function didsOf(proofs: unknown[]): string[] {
  return proofs.map((proof) => parseDid((proof as Record<string, string>).verificationMethod).did)
}

/** Verifies a presentation and its credentials that are all signed with a legacy suite; vc-js does both in one call. */
async function verifyLegacyProofs(
  agentContext: AgentContext,
  { presentation, challenge, domain }: VerifyV2PresentationOptions,
  credentials: JsonObject[],
): Promise<ProofResult> {
  const WalletKeyPair = createKmsKeyPairClass(agentContext)
  const result = await vcLibraries.vc.verify({
    presentation,
    suite: [presentation, ...credentials].flatMap(({ proof }) => suitesForProofs(proof, WalletKeyPair)),
    challenge,
    domain,
    documentLoader: withInlineContexts(resolveDocumentLoader(agentContext)),
    checkStatus: () => ({ verified: true }),
  })
  if (!result.verified) return { error: result.error ?? new Error('Presentation proof is invalid') }

  // vc-js accepts a proof set when one of its proofs is valid, so only the valid ones say who signed
  const results = (result.presentationResult as unknown as { results: Array<{ verified: boolean; proof: unknown }> })
    .results
  return { signers: didsOf(results.filter(({ verified }) => verified).map(({ proof }) => proof)) }
}

/** Verifies a presentation with a Data Integrity proof, and then each credential with its own kind of proof. */
async function verifyDataIntegrityProofs(
  agentContext: AgentContext,
  { presentation, challenge, domain }: VerifyV2PresentationOptions,
  credentials: JsonObject[],
): Promise<ProofResult> {
  const result = await agentContext.dependencyManager
    .resolve(W3cDataIntegrityApi)
    .verifySecuredDocument(presentation as never, { expectedProofPurpose: 'authentication', challenge, domain })
  if (!result.verified) {
    const [{ title, detail }] = result.errors
    return { error: new Error(`Presentation proof is invalid: ${detail ?? title}`) }
  }

  const signers = didsOf(asArray(presentation.proof))
  const holder = presentation.holder as string | { id?: string } | undefined
  const holderId = typeof holder === 'string' ? holder : holder?.id
  if (holderId && !signers.includes(holderId)) {
    return { error: new Error(`Presentation is not signed by its holder ${holderId}`) }
  }

  for (const credential of credentials) {
    const { isValid, error } = await verifyV2Credential(agentContext, { credential })
    if (!isValid) return { error: error ?? new Error('Credential proof is invalid') }
  }
  return { signers }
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
    const { presentation } = options
    const credentials = asArray(presentation.verifiableCredential) as JsonObject[]
    const verifyProofs = hasDataIntegrityProof(presentation) ? verifyDataIntegrityProofs : verifyLegacyProofs
    const { signers, error } = await verifyProofs(agentContext, options, credentials)
    if (error) return { isValid: false, error }

    for (const credential of credentials) {
      const subjectIds = asArray(credential.credentialSubject)
        .map((subject) => (subject as { id?: string } | undefined)?.id)
        .filter((id): id is string => typeof id === 'string')
      if (subjectIds.length > 0 && !subjectIds.some((id) => signers.includes(parseDid(id).did))) {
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
