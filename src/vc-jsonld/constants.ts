/**
 * Constants for VCDM 2.0 JSON-LD (Data Integrity / ldp_vc) signing and verification.
 *
 * Credo 0.6.x does not expose an `ldp_vc` path for VCDM 2.0 (`W3cV2CredentialService`
 * only supports `vc+jwt` and `vc+sd-jwt`), so this module wires the low-level
 * `@digitalcredentials/vc` + `@digitalcredentials/jsonld-signatures` primitives that
 * Credo uses internally, bypassing the V1 `W3cJsonLdVerifiableCredential` model.
 */

export const CREDENTIALS_V2_CONTEXT_URL = 'https://www.w3.org/ns/credentials/v2'
export const STATUS_V1_CONTEXT_URL = 'https://www.w3.org/ns/credentials/status/v1'

/**
 * Legacy suite a VCDM 2.0 presentation is signed with. It fits `Ed25519VerificationKey2018` verification methods, which
 * is what an Ed25519 `did:key` resolves to.
 */
export const DEFAULT_V2_PROOF_TYPE = 'Ed25519Signature2018'

export const SUPPORTED_V2_PROOF_TYPES = ['Ed25519Signature2018', 'Ed25519Signature2020'] as const

export type SupportedV2ProofType = (typeof SUPPORTED_V2_PROOF_TYPES)[number]

/**
 * The only verification method type each legacy suite can be verified with. Any other type, such as `JsonWebKey2020` or
 * `Multikey`, needs a Data Integrity proof.
 */
export const V2_PROOF_VERIFICATION_METHOD_TYPES: Record<SupportedV2ProofType, string> = {
  Ed25519Signature2018: 'Ed25519VerificationKey2018',
  Ed25519Signature2020: 'Ed25519VerificationKey2020',
}

/** The legacy suite that can be verified with a verification method type, if there is one. */
export function legacyV2ProofTypeFor(verificationMethodType: string): SupportedV2ProofType | undefined {
  return SUPPORTED_V2_PROOF_TYPES.find((type) => V2_PROOF_VERIFICATION_METHOD_TYPES[type] === verificationMethodType)
}

/** W3C Data Integrity cryptosuite Credo signs VCDM 2.0 `ldp_vc` credentials with (`DataIntegrityProof`). */
export const VCDM2_DATA_INTEGRITY_CRYPTOSUITE = 'eddsa-jcs-2022'

/**
 * Proofs an OID4VCI offer can ask for on a VCDM 2.0 `ldp_vc` credential (`proofType` on the offered credential).
 * `eddsa-jcs-2022` is signed by Credo; the legacy Ed25519 suites by `signV2Credential` in this folder.
 */
export const VCDM2_LDP_PROOF_TYPES = [VCDM2_DATA_INTEGRITY_CRYPTOSUITE, ...SUPPORTED_V2_PROOF_TYPES] as const

export type Vcdm2LdpProofType = (typeof VCDM2_LDP_PROOF_TYPES)[number]

/** Proof of a VCDM 2.0 `ldp_vc` credential whose offer names none. */
export const DEFAULT_VCDM2_LDP_PROOF_TYPE: Vcdm2LdpProofType = VCDM2_DATA_INTEGRITY_CRYPTOSUITE

export function isLegacyV2ProofType(proofType: unknown): proofType is SupportedV2ProofType {
  return (SUPPORTED_V2_PROOF_TYPES as readonly unknown[]).includes(proofType)
}
