import type { SignerMethod } from '../../../enums/enum'
import type { MdocNameSpaces } from '@credo-ts/core'
import type { OpenId4VciCredentialFormatProfile } from '@credo-ts/openid4vc'

export interface OpenId4VciOfferCredentials {
  credentialSupportedId: string
  format: OpenId4VciCredentialFormatProfile
  signerOptions: {
    method: SignerMethod
    did?: string
    x5c?: string[]
    keyId?: string
  }
  /**
   * Proof of a VCDM 2.0 (`version: 'v2.0'`) `ldp_vc` credential: a W3C Data Integrity proof with the
   * `eddsa-jcs-2022` cryptosuite (default), or a linked data signature `Ed25519Signature2018` or
   * `Ed25519Signature2020`. All need an Ed25519 issuer key; `Ed25519Signature2020` also needs an
   * `Ed25519VerificationKey2020` verification method (such as a `did:web` created with that type), which
   * `Ed25519Signature2018` can't use.
   * Not allowed for other formats or VCDM 1.1.
   */
  proofType?: 'eddsa-jcs-2022' | 'Ed25519Signature2018' | 'Ed25519Signature2020'
  statusListDetails?: {
    listId: string
    index: number
    /**
     * Number of entries for SD-JWT status lists; for bitstring status lists this is the
     * number of bits (multiple of 8, at least 131072).
     */
    listSize?: number
  }
}

export interface DisclosureFrameForOffer {
  _sd?: string[]
  [claim: string]: DisclosureFrameForOffer | DisclosureFrameForOffer[] | string[] | undefined
}

export interface IssuerObject {
  id: string
  name?: string
  [key: string]: unknown
}

export interface CredentialSubject {
  id?: string
  [key: string]: unknown
}

export interface OpenId4VciOfferSdJwtCredential extends OpenId4VciOfferCredentials {
  payload: {
    vct?: string
    issuer?: string | IssuerObject
    credentialSubject?: CredentialSubject | CredentialSubject[]
    validFrom?: string | Date
    validUntil?: string | Date
    [key: string]: unknown
  }
  disclosureFrame?: DisclosureFrameForOffer
}
export interface ValidityInfo {
  signed: Date
  validFrom: Date
  validUntil: Date
  expectedUpdate?: Date
}

export interface OpenId4VciOfferMdocCredential extends OpenId4VciOfferCredentials {
  payload: {
    docType: 'org.iso.18013.5.1.mDL' | (string & {})
    validityInfo?: Partial<ValidityInfo>
    namespaces: MdocNameSpaces
  }
}

export interface OpenId4VciOfferW3cCredential extends OpenId4VciOfferCredentials {
  payload: {
    verificationMethod?: string
    credentialSubject?: CredentialSubject | CredentialSubject[]
    issuer?: string | { id: string; [key: string]: unknown }
    validFrom?: string | Date
    validUntil?: string | Date
    '@context'?: string | string[]
    type?: string | string[]
    [key: string]: unknown
  }
}

export interface OpenId4VcIssuanceSessionsCreateOffer {
  publicIssuerId: string
  credentials: Array<OpenId4VciOfferSdJwtCredential | OpenId4VciOfferMdocCredential | OpenId4VciOfferW3cCredential>
  authorizationCodeFlowConfig?: {
    authorizationServerUrl: string
    requirePresentationDuringIssuance?: boolean
    issuerState?: string
  }
  preAuthorizedCodeFlowConfig?: {
    preAuthorizedCode?: string
    txCode?: {
      description?: string
      length?: number
      input_mode?: 'numeric' | 'text'
    }
    authorizationServerUrl: string
  }
  issuanceMetadata?: Record<string, unknown>
  statusListDetails?: {
    listId: string
    index: number
    /**
     * Number of entries for SD-JWT status lists; for bitstring status lists this is the
     * number of bits (multiple of 8, at least 131072).
     */
    listSize?: number
  }
  isRevocable?: boolean
  version?: 'v1.1' | 'v2.0'
}

export interface X509GenericRecordContent {
  dcs?: string | string[]
  root?: string
}

export interface X509GenericRecord {
  id: string
  content?: X509GenericRecordContent
}

export interface Logo {
  uri?: string
  alt_text?: string
  [key: string]: unknown
}

export interface CredentialDisplay {
  name?: string
  locale?: string
  logo?: Logo
  [key: string]: unknown
}

export interface AuthorizationServerClientAuth {
  clientId: string
  clientSecret: string
}

export interface AuthorizationServerConfig {
  issuer: string
  clientAuthentication?: AuthorizationServerClientAuth
}

export interface BatchCredentialIssuanceOptions {
  batchSize: number
}

export interface KeyAttestationRequiredRecords {
  key_storage: string[]
  user_authentication: string[]
}
export interface ProofTypeConfig {
  proof_signing_alg_values_supported: string[]
  key_attestations_required?: KeyAttestationRequiredRecords
}

export interface CredentialConfigurationDisplay {
  name: string
  locale?: string
  logo?: Logo
  description?: string
  background_color?: string
  background_image?: Logo
  text_color?: string
}

export interface CredentialDefinition {
  type: string[]
  [key: string]: any
}

export interface Claim {
  path: string[]
  display?: ClaimDisplay[]
  mandatory?: boolean
}

export interface ClaimDisplay {
  name: string
  locale: string
}
export interface CredentialMetadata {
  display: CredentialDisplay[]
  claims: Claim[]
}

export interface CredentialConfigurationSupportedWithFormats {
  format: 'vc+sd-jwt' | 'mso_mdoc' | 'jwt_vc_json' | string
  vct?: string
  doctype?: string
  scope?: string
  cryptographic_binding_methods_supported?: string[]
  credential_signing_alg_values_supported?: string[] | number[]
  proof_types_supported?: Record<string, ProofTypeConfig>
  credential_definition?: CredentialDefinition
  credential_metadata?: CredentialMetadata
}
export interface CreateIssuerOptions {
  issuerId?: string
  accessTokenSignerKeyType?: any
  display?: CredentialDisplay[]
  authorizationServerConfigs?: AuthorizationServerConfig[]
  dpopSigningAlgValuesSupported?: string[]
  credentialConfigurationsSupported: Record<string, CredentialConfigurationSupportedWithFormats>
  batchCredentialIssuance?: BatchCredentialIssuanceOptions
}

export interface UpdateIssuerRecordOptions {
  display?: CredentialDisplay[]
  dpopSigningAlgValuesSupported?: string[]
  credentialConfigurationsSupported: Record<string, CredentialConfigurationSupportedWithFormats>
  batchCredentialIssuance?: BatchCredentialIssuanceOptions
}

export interface RevokeIssuanceSessionEntry {
  /** Status list id of the credential to revoke, as stored in the session's StatusListInfo */
  listId: string
  /** Index of the credential in the status list (integer >= 0) */
  index: number
}

export interface RevokeIssuanceSessionOptions {
  /**
   * Credentials to revoke, selected by (listId, index). When omitted, every credential
   * of the session is revoked. When present it must be a non-empty array, and every
   * entry must belong to the session. The server limits how many entries one request may
   * select (REVOKE_MAX_ENTRIES, 100 by default).
   * @minItems 1
   */
  entries?: RevokeIssuanceSessionEntry[]
}

export interface RevokedIssuanceSessionEntry {
  /**
   * Credential configuration recorded for this status list entry when the session was created. It labels the
   * entry; the status list server confirms the update of the (listId, index) slot, not the credential.
   */
  credentialSupportedId?: string
  listId: string
  index: number
  mechanism: 'bitstring' | 'token'
}

export interface RevokeIssuanceSessionResult {
  message: string
  revoked: RevokedIssuanceSessionEntry[]
}
