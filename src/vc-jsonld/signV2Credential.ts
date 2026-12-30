import type { SupportedV2ProofType } from './constants'
import type { AgentContext, JsonObject, W3cV2DataIntegrityVerifiableCredential } from '@credo-ts/core'

import {
  ClaimFormat,
  DidsApi,
  Ed25519Signature2018,
  Ed25519Signature2020,
  JsonTransformer,
  VerificationMethod,
  W3cV2Credential,
  W3cV2CredentialService,
  getPublicJwkFromVerificationMethod,
  parseDid,
  vcLibraries,
} from '@credo-ts/core'

import { SUPPORTED_V2_PROOF_TYPES, VCDM2_DATA_INTEGRITY_CRYPTOSUITE, legacyV2ProofTypeFor } from './constants'
import { resolveDocumentLoader, withInlineContexts, type JsonLdDocumentLoader } from './documentLoader'
import { createKmsKeyPairClass } from './kmsKeyPair'

const SUITE_CLASSES: Record<string, any> = {
  Ed25519Signature2018,
  Ed25519Signature2020,
}

export interface SignV2CredentialOptions {
  credential: JsonObject
  verificationMethod: string
  /** Legacy suite to sign with. Without it, the proof that fits the verification method is used. */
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

/**
 * Signs with a W3C Data Integrity proof (`eddsa-jcs-2022`), which works with an Ed25519 key in any verification method
 * type, such as `JsonWebKey2020` and `Multikey`.
 */
async function signWithDataIntegrity(
  agentContext: AgentContext,
  options: SignV2CredentialOptions,
): Promise<Record<string, unknown>> {
  const signed = (await agentContext.dependencyManager.resolve(W3cV2CredentialService).signCredential(agentContext, {
    format: ClaimFormat.DiVc,
    credential: JsonTransformer.fromJSON(options.credential, W3cV2Credential),
    cryptosuite: VCDM2_DATA_INTEGRITY_CRYPTOSUITE,
    verificationMethod: options.verificationMethod,
  })) as W3cV2DataIntegrityVerifiableCredential
  return signed.securedCredential as unknown as Record<string, unknown>
}

/**
 * Signs a VCDM 2.0 (`ldp_vc`) credential using Credo's low-level Data Integrity
 * primitives, working around the (V1-only) `W3cJsonLdVerifiableCredential` model.
 *
 * Without a `proofType`, a verification method that no legacy Ed25519 suite can be verified with gets an
 * `eddsa-jcs-2022` proof. A `proofType` that can't be verified with the verification method is refused.
 *
 * @returns The signed credential as a plain JSON object (raw proof, no V1 model).
 */
export async function signV2Credential(
  agentContext: AgentContext,
  options: SignV2CredentialOptions,
): Promise<Record<string, unknown>> {
  const documentLoader = withInlineContexts(options.documentLoader ?? resolveDocumentLoader(agentContext))
  const WalletKeyPair = createKmsKeyPairClass(agentContext)
  const { publicJwk: signingKey, verificationMethodType } = await resolveSigningKeyWithType(
    agentContext,
    options.verificationMethod,
    documentLoader,
  )
  const matchingProofType = legacyV2ProofTypeFor(verificationMethodType)
  const proofType = options.proofType ?? matchingProofType
  if (!proofType) return signWithDataIntegrity(agentContext, options)
  const SuiteClass = getSuiteClass(proofType)
  if (proofType !== matchingProofType) {
    throw new Error(
      `${proofType} can't be verified with the ${verificationMethodType} verification method ${options.verificationMethod}`,
    )
  }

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
