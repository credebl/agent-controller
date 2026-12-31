import type { SupportedV2ProofType } from './constants'
import type { AgentContext, JsonObject } from '@credo-ts/core'

import {
  DidsApi,
  Ed25519Signature2018,
  Ed25519Signature2020,
  JsonTransformer,
  VerificationMethod,
  getPublicJwkFromVerificationMethod,
  parseDid,
  vcLibraries,
} from '@credo-ts/core'

import { BadRequestError } from '../errors/errors'

import { DEFAULT_V2_PROOF_TYPE, SUPPORTED_V2_PROOF_TYPES } from './constants'
import {
  findUndefinedTerms,
  resolveDocumentLoader,
  withInlineContexts,
  type JsonLdDocumentLoader,
} from './documentLoader'
import { createKmsKeyPairClass } from './kmsKeyPair'

const SUITE_CLASSES: Record<string, any> = {
  Ed25519Signature2018,
  Ed25519Signature2020,
}

export interface SignV2CredentialOptions {
  credential: JsonObject
  verificationMethod: string
  proofType?: SupportedV2ProofType
  proofPurpose?: any
  created?: string
  documentLoader?: JsonLdDocumentLoader
}

function resolveIssuerId(credential: JsonObject): string {
  const issuer = credential.issuer
  if (typeof issuer === 'string') return issuer
  if (issuer && typeof issuer === 'object' && typeof (issuer as { id?: unknown }).id === 'string') {
    return (issuer as { id: string }).id
  }
  throw new Error('Unable to resolve issuer id from credential')
}

function getSuiteClass(proofType: string): any {
  const SuiteClass = SUITE_CLASSES[proofType]
  if (!SuiteClass) {
    throw new Error(`Unsupported VCDM 2.0 proof type '${proofType}'. Supported: ${SUPPORTED_V2_PROOF_TYPES.join(', ')}`)
  }
  return SuiteClass
}

async function resolveSigningKeyWithType(
  agentContext: AgentContext,
  verificationMethod: string,
  documentLoader: JsonLdDocumentLoader,
) {
  const dids = agentContext.dependencyManager.resolve(DidsApi)
  const verificationMethodObject = await documentLoader(verificationMethod)
  const verificationMethodInstance = JsonTransformer.fromJSON(verificationMethodObject.document, VerificationMethod)
  const did = parseDid(verificationMethod)
  const publicJwk = getPublicJwkFromVerificationMethod(verificationMethodInstance)
  const [didRecord] = await dids.getCreatedDids({ did: did.did })
  if (didRecord) {
    publicJwk.keyId =
      didRecord.keys?.find(({ didDocumentRelativeKeyId }) => didDocumentRelativeKeyId === `#${did.fragment}`)
        ?.kmsKeyId ?? publicJwk.legacyKeyId
  } else {
    publicJwk.keyId = publicJwk.legacyKeyId
  }
  return { publicJwk, verificationMethodType: verificationMethodInstance.type }
}

export async function resolveSigningKey(
  agentContext: AgentContext,
  verificationMethod: string,
  documentLoader: JsonLdDocumentLoader,
): Promise<ReturnType<typeof getPublicJwkFromVerificationMethod>> {
  return (await resolveSigningKeyWithType(agentContext, verificationMethod, documentLoader)).publicJwk
}

/** The Ed25519 suite matching the verification method type, since each suite rejects the other's key type. */
function inferProofType(verificationMethodType: string): SupportedV2ProofType {
  return verificationMethodType === 'Ed25519VerificationKey2020' ? 'Ed25519Signature2020' : DEFAULT_V2_PROOF_TYPE
}

/**
 * Signs a VCDM 2.0 (`ldp_vc`) credential using Credo's low-level Data Integrity
 * primitives, working around the (V1-only) `W3cJsonLdVerifiableCredential` model.
 *
 * @throws BadRequestError when a term is not defined by the credential's contexts, as the signature would not cover it.
 * @returns The signed credential as a plain JSON object (raw proof, no V1 model).
 */
export async function signV2Credential(
  agentContext: AgentContext,
  options: SignV2CredentialOptions,
): Promise<Record<string, unknown>> {
  const documentLoader = withInlineContexts(options.documentLoader ?? resolveDocumentLoader(agentContext))
  const undefinedTerms = await findUndefinedTerms(options.credential, documentLoader)
  if (undefinedTerms) throw new BadRequestError(`The credential cannot be signed: ${undefinedTerms.message}`)

  const WalletKeyPair = createKmsKeyPairClass(agentContext)
  const { publicJwk: signingKey, verificationMethodType } = await resolveSigningKeyWithType(
    agentContext,
    options.verificationMethod,
    documentLoader,
  )
  const proofType = options.proofType ?? inferProofType(verificationMethodType)
  const SuiteClass = getSuiteClass(proofType)

  const keyPair = new WalletKeyPair({
    controller: resolveIssuerId(options.credential),
    id: options.verificationMethod,
    publicJwk: signingKey,
  })

  const suite = new SuiteClass({
    key: keyPair,
    LDKeyClass: WalletKeyPair,
    proof: { verificationMethod: options.verificationMethod },
    useNativeCanonize: false,
    date: options.created ?? new Date().toISOString(),
  })

  const issueOptions: Record<string, unknown> = {
    credential: options.credential,
    suite,
    documentLoader,
  }
  if (options.proofPurpose) issueOptions.purpose = options.proofPurpose

  return await vcLibraries.vc.issue(issueOptions)
}
