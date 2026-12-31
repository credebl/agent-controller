import type { TrustedIssuerDidOption } from '../../types'
import type { ResolveOpenId4VpAuthorizationRequestOptions } from '@credo-ts/openid4vc'

export interface ResolveCredentialOfferBody {
  credentialOfferUri: string
}

export interface RequestCredentialBody {
  credentialOfferUri: string
  /**
   * Credential configuration ids to request. Each must be in the offer. Defaults to all offered ids.
   */
  credentialsToRequest?: string[]
  authorizationCode?: string
  codeVerifier?: string
  txCode?: string
  tags?: CredentialTags
  /**
   * Bind the credentials to this DID instead of a new key: a verification method id
   * (e.g. `did:web:example.com#key-1`), or a bare DID to use its first authentication key.
   * The DID must have been created or imported in this wallet.
   * @example "did:web:example.com#key-1"
   */
  holderDidUrl?: string
  /**
   * What to do when the issuer does not support `holderDidUrl` (DID method or key algorithm):
   * `require` fails the request, `prefer` binds to a new key instead. Ignored without `holderDidUrl`.
   * Defaults to `require` when omitted; no tsoa default is emitted here so a nested `binding.policy`
   * can be used on its own without appearing to conflict with this field.
   */
  bindingPolicy?: CredentialBindingPolicy
  /**
   * Per-offer choice of how the credential is bound to the holder. The flat `holderDidUrl` and `bindingPolicy`
   * fields remain valid; when both forms are supplied, their values must agree.
   */
  binding?: CredentialBindingOptions
  /**
   * Send OID4VCI notifications to the issuer: `credential_accepted` for each stored credential and
   * `credential_failure` for each one that could not be stored. Only for credentials with a
   * `notification_id`, and only when the issuer has a `notification_endpoint`.
   * @default true
   */
  sendNotification?: boolean
}

export type CredentialBindingPolicy = 'require' | 'prefer'

/** `new-key` creates a fresh, unlinkable key; `existing-did` binds to a DID already in the wallet. */
export type CredentialBindingMode = 'new-key' | 'existing-did'

/**
 * Holder-controlled binding selection for one credential offer. `holderDidUrl` is required for `existing-did` and
 * forbidden for `new-key`. `didMethod` and `signatureAlgorithm` only apply to fresh keys.
 */
export interface CredentialBindingOptions {
  mode: CredentialBindingMode
  holderDidUrl?: string
  policy?: CredentialBindingPolicy
  /** DID method for a fresh key, e.g. `did:jwk` or `did:key`. */
  didMethod?: string
  /** JWA algorithm for the fresh key's proof of possession, e.g. `EdDSA`, `ES256` or `RS256`. */
  signatureAlgorithm?: string
}

export type CredentialNotificationEvent = 'credential_accepted' | 'credential_failure'

/**
 * Outcome of the OID4VCI notification for one received credential. A notification that is not
 * sent does not fail the request.
 */
export type CredentialNotificationResult =
  | { status: 'sent'; event: CredentialNotificationEvent }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; event: CredentialNotificationEvent; reason: string }

export type CredentialTags = Record<string, string | string[] | undefined>

export interface ImportCredentialBody {
  /**
   * A compact SD-JWT VC as issued (ending with `~`), a W3C VCDM 1.1 JWT credential, or a W3C JSON-LD credential with
   * its `proof`.
   */
  credential: string | Record<string, unknown>
  /**
   * Issuer DIDs to accept. When omitted, any issuer whose signature verifies is accepted, except that a certificate
   * signed SD-JWT VC must chain to the agent's trust list. Not supported for a VCDM 2.0 credential with a legacy
   * Ed25519 proof.
   */
  trustedIssuers?: TrustedIssuerDidOption[]
  tags?: CredentialTags
}

export type ImportedCredentialFormat = 'dc+sd-jwt' | 'jwt_vc_json' | 'ldp_vc'

/**
 * How an imported credential is bound to this wallet. `none`: the credential names no holder, so it can only be
 * presented to a verifier that sets `require_cryptographic_holder_binding` to `false`.
 */
export interface ImportedCredentialHolderBinding {
  method: 'did' | 'jwk' | 'none'
  /** The holder DID or DID URL, for `did` */
  id?: string
}

export interface ImportCredentialResponse {
  /** The credential record id, as used in `selectedCredentials` */
  id: string
  format: ImportedCredentialFormat
  holderBinding: ImportedCredentialHolderBinding
  record: Record<string, unknown>
}

export interface CredentialListQuery {
  q?: string
  page?: number
  pageSize?: number
  credentialType?: string
  vct?: string
  docType?: string
  types?: string
  issuer?: string
  name?: string
  reference?: string
}

export interface PaginationMeta {
  page: number
  pageSize: number
  total: number
  totalPages: number
  hasNextPage: boolean
  hasPreviousPage: boolean
}

export interface PaginatedResponse<T> {
  data: T[]
  pagination: PaginationMeta
  filters?: CredentialListQuery
}

export type PaginatedCredentials<T> = PaginatedResponse<T>

export interface AuthorizeRequestCredentialOffer {
  credentialOfferUri: string
  credentialsToRequest: string[]
}

export interface ResolveProofRequest {
  proofRequestUri: string
  options?: ResolveOpenId4VpAuthorizationRequestOptions
}

/**
 * Optional caller selection of the credentials to present. Keys are presentation-exchange input descriptor ids or
 * DCQL credential query ids, values are the ids of the credential records to use for that descriptor/query.
 */
export interface ProofRequestCredentialSelection {
  [descriptorOrQueryId: string]: string[]
}

export interface AcceptProofRequest {
  proofRequestUri: string
  options?: ResolveOpenId4VpAuthorizationRequestOptions
  selectedCredentials?: ProofRequestCredentialSelection
}

export interface DeleteCredentialBody {
  credentialType: CredentialType
  credentialId: string
}

export enum CredentialType {
  SD_JWT = 'sd-jwt-vc',
  MSO_MDOC = 'mso_mdoc',
  W3C_VC = 'w3c-vc',
}
