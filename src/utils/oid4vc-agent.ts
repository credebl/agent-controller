import type { DisclosureFrame } from '../controllers/types'
import type { AgentContext, SdJwtVcHolderBinding } from '@credo-ts/core'
import type {
  OpenId4VcCredentialHolderBinding,
  OpenId4VcCredentialHolderDidBinding,
  OpenId4VciCredentialRequestToCredentialMapper,
  OpenId4VciSignMdocCredentials,
  OpenId4VciSignSdJwtCredentials,
} from '@credo-ts/openid4vc'

import {
  Agent,
  ClaimFormat,
  CredoError,
  DidsApi,
  LogLevel,
  X509Certificate,
  X509ModuleConfig,
  X509Service,
  W3cCredential,
  W3cV2Credential,
  JsonTransformer,
  CREDENTIALS_CONTEXT_V1_URL,
  CREDENTIALS_CONTEXT_V2_URL,
} from '@credo-ts/core'
import { OpenId4VciCredentialFormatProfile } from '@credo-ts/openid4vc'
import { container } from 'tsyringe'

import { getStoredX509Chain } from '../controllers/x509/didX509.utils'
import { SignerMethod } from '../enums/enum'
import { DEFAULT_VCDM2_LDP_PROOF_TYPE, isLegacyV2ProofType } from '../vc-jsonld/constants'
import { installOpenId4VciV2LdpSigning } from '../vc-jsonld/oid4vciV2Signing'
import { installOpenId4VpV2Ldp } from '../vc-jsonld/oid4vpV2'

import { validateAuthConfig } from './auth'
import { checkX509Certificates, processIsoImages } from './helpers'
import { TsLogger } from './logger'
import { buildMdocValidityInfo } from './mdocValidity'
import { assertCredentialNotRevoked, installRevokedCredentialSessionState } from './revokedCredentialIssuance'
import { bindW3cCredentialSubject } from './w3cCredentialSubject'

const logger = new TsLogger(LogLevel.Info)

export function getMixedCredentialRequestToCredentialMapper(): OpenId4VciCredentialRequestToCredentialMapper {
  return async ({
    holderBinding,
    issuanceSession,
    credentialConfigurationId,
    credentialConfiguration,
    agentContext,
    authorization,
  }) => {
    const requestedFormat = credentialConfiguration.format as string
    const issuanceMetadata = issuanceSession.issuanceMetadata
    if (!issuanceMetadata?.['credentials']) throw new Error('credential payload is not provided')

    const allCredentialPayload = issuanceMetadata?.['credentials']

    // Returns an array of all matching credentials
    const credentialPayload = Array.isArray(allCredentialPayload)
      ? allCredentialPayload.filter(
          (c: Record<string, unknown>) => c.credentialSupportedId === credentialConfigurationId,
        )
      : []
    if (credentialPayload.length === 0) {
      throw new Error(`No credential payload found for credentialConfigurationId: ${credentialConfigurationId}`)
    }
    await assertCredentialNotRevoked(agentContext, issuanceSession, credentialConfigurationId)

    const credential = credentialPayload[0]
    let issuerDidVerificationMethod: string | undefined = ''
    let issuerx509certificate: string[] | undefined
    let issuerDidX5c: X509Certificate[] | undefined

    if (credential.signerOptions.method === SignerMethod.Did) {
      if (credential.signerOptions.did) {
        const didsApi = agentContext.dependencyManager.resolve(DidsApi)
        const didDocument = await didsApi.resolveDidDocument(credential.signerOptions.did)
        // Set the first verificationMethod as backup, in case we won't find a match
        if (didDocument.verificationMethod?.[0].id) {
          issuerDidVerificationMethod = didDocument.verificationMethod?.[0].id
        }

        if (!issuerDidVerificationMethod) {
          throw new Error('DID must be provided when using Did as signer method')
        }

        if (credential.signerOptions.did.startsWith('did:x509:')) {
          if (!isSdJwtFormat(requestedFormat)) {
            throw new Error(
              `did:x509 can only sign SD-JWT VC credentials, use the x5c signer method for ${requestedFormat}`,
            )
          }
          issuerDidX5c = await getDidX509Certificates(agentContext, credential.signerOptions.did)
        }
      }
    } else if (credential.signerOptions.method === SignerMethod.X5c) {
      if (credential.signerOptions.x5c) {
        issuerx509certificate = credential.signerOptions.x5c // as string[] | undefined;

        if (!issuerx509certificate) {
          throw new Error('x509certificate must be provided when using x5c as signer method')
        }
      }
    }

    if (credentialConfigurationId === 'PresentationAuthorization') {
      return handlePresentationAuthorization(agentContext, credentialConfiguration, authorization, holderBinding)
    }

    if (credentialConfiguration.format === OpenId4VciCredentialFormatProfile.MsoMdoc) {
      return handleMsoMdocFormat(
        agentContext,
        credentialConfiguration,
        credential,
        holderBinding,
        issuerx509certificate,
      )
    }

    // Both `dc+sd-jwt` and `vc+sd-jwt` are signed with the same sd-jwt API. Credo's
    // OpenId4VcIssuerService accepts `ClaimFormat.SdJwtDc` sign options for either
    // configuration format and passes the format through as the credential `typ` header.
    if (
      credentialConfiguration.format === OpenId4VciCredentialFormatProfile.SdJwtDc ||
      credentialConfiguration.format === OpenId4VciCredentialFormatProfile.SdJwtVc
    ) {
      return handleSdJwtDcFormat(
        agentContext,
        credentialConfiguration,
        credentialConfigurationId,
        credential,
        credentialPayload,
        holderBinding,
        issuerDidVerificationMethod,
        issuerx509certificate,
        issuerDidX5c,
      )
    }

    if (
      credentialConfiguration.format === OpenId4VciCredentialFormatProfile.JwtVcJson ||
      credentialConfiguration.format === OpenId4VciCredentialFormatProfile.JwtVcJsonLd ||
      credentialConfiguration.format === OpenId4VciCredentialFormatProfile.LdpVc
    ) {
      return (await handleW3cCredentialFormat(
        agentContext,
        credentialConfiguration,
        credential,
        credentialPayload[0]?.payload,
        holderBinding,
        issuerDidVerificationMethod,
      )) as any
    }

    throw new Error('Invalid request format ' + requestedFormat)
  }
}

function assertDidBasedHolderBinding(
  holderBinding: OpenId4VcCredentialHolderBinding,
): asserts holderBinding is OpenId4VcCredentialHolderDidBinding {
  if (holderBinding.method !== 'did') {
    throw new CredoError('Only did based holder bindings supported for this credential type')
  }
}
export interface OpenId4VcIssuanceSessionCreateOfferSdJwtCredentialOptions {
  /**
   * The id of the `credential_supported` entry that is present in the issuer
   * metadata. This id is used to identify the credential that is being offered.
   *
   * @example "ExampleCredentialSdJwtVc"
   */
  credentialSupportedId: string

  /**
   * The format of the credential that is being offered.
   * MUST match the format of the `credential_supported` entry.
   *
   * @example {@link OpenId4VciCredentialFormatProfile.SdJwtVc}
   */
  format: OpenId4VciCredentialFormatProfile

  /**
   * The payload of the credential that will be issued.
   *
   * If `vct` claim is included, it MUST match the `vct` claim from the issuer metadata.
   * If `vct` claim is not included, it will be added automatically.
   *
   * @example
   * {
   *   "first_name": "John",
   *   "last_name": "Doe",
   *   "age": {
   *      "over_18": true,
   *      "over_21": true,
   *      "over_65": false
   *   }
   * }
   */
  payload: {
    vct?: string
    issuer?: any
    credentialSubject?: any
    validFrom?: string
    validUntil?: string
    issuanceDate?: string
    expirationDate?: string
    [key: string]: unknown
  }

  /**
   * Disclosure frame indicating which fields of the credential can be selectively disclosed.
   *
   * @example
   * {
   *   "first_name": false,
   *   "last_name": false,
   *   "age": {
   *      "over_18": true,
   *      "over_21": true,
   *      "over_65": true
   *   }
   * }
   */
  disclosureFrame: DisclosureFrame
}

async function verifyX509CertificateTrust(
  certificateChain: X509Certificate[],
  isDedicated: boolean,
  tenantId?: string,
): Promise<boolean> {
  const x509Certificates = certificateChain.map((cert) => cert.toString('base64'))
  return checkX509Certificates(x509Certificates, isDedicated, tenantId)
}

export async function getTrustedCerts(params: {
  certificateChain: X509Certificate[]
  tenantId?: string
}): Promise<boolean> {
  const { tenantId, certificateChain } = params

  const agent = container.resolve(Agent)
  if (!agent) {
    throw new Error('[getTrustedCerts] agent not available in container')
  }

  if (certificateChain.length === 0) {
    throw new Error('[getTrustedCerts] certificate chain is required but was not provided')
  }

  const isDedicated = !('tenants' in agent.modules)
  logger.info(`[getTrustedCerts] agent type: ${isDedicated ? 'dedicated' : 'shared'}`)

  if (!isDedicated && !tenantId) {
    throw new Error('[getTrustedCerts] tenantId is required for shared agents')
  }

  const isTrusted = await verifyX509CertificateTrust(certificateChain, isDedicated, tenantId)
  if (!isTrusted) {
    logger.warn(`[getTrustedCerts] certificate chain not trusted${isDedicated ? '' : ` for tenantId: ${tenantId}`}`)
  }

  return isTrusted
}

/**
 * ClientAuth flow: verifies the certificate chain against the trust-service using a platform token.
 * Returns the PEM certs if trusted, empty array if not.
 */
export async function getX509CertsByClientToken(
  tenantId: string,
  certificateChain: X509Certificate[],
): Promise<string[]> {
  const isTrusted = await getTrustedCerts({ certificateChain, tenantId })

  if (!isTrusted) {
    logger.warn(`[getX509CertsByClientToken] certificate chain not trusted for tenantId: ${tenantId}`)
    return []
  }

  return certificateChain.map((cert) => cert.toString('pem'))
}

/**
 * Returns the trust list URL without credentials, query string and fragment. Trust list errors are saved on the
 * verification session and returned by the API, so they must not contain a token that is part of the URL.
 */
function redactTrustListUrl(trustListUrl: string): string {
  let url: URL
  try {
    url = new URL(trustListUrl)
  } catch {
    throw new Error('[getX509CertsByUrl] TRUST_LIST_URL is not a valid URL')
  }
  url.username = ''
  url.password = ''
  url.search = ''
  url.hash = ''
  return url.toString()
}

export async function getX509CertsByUrl(): Promise<string[]> {
  const trustListUrl = process.env.TRUST_LIST_URL
  if (!trustListUrl) throw new Error('[getX509CertsByUrl] TRUST_LIST_URL is not configured')

  const trustList = `trust list at TRUST_LIST_URL (${redactTrustListUrl(trustListUrl)})`
  logger.info(`[getX509CertsByUrl] fetching ${trustList}`)

  // Only the error code: the message of a fetch error can contain the full URL
  const fetchError = (error: unknown) => {
    const code = (error as { cause?: { code?: string } }).cause?.code
    return new Error(`[getX509CertsByUrl] ${trustList} could not be fetched${code ? `: ${code}` : ''}`)
  }

  const response = await fetch(trustListUrl).catch((error: unknown) => {
    throw fetchError(error)
  })

  if (!response.ok) {
    throw new Error(`[getX509CertsByUrl] ${trustList} could not be fetched: HTTP ${response.status}`)
  }

  const body = await response.text().catch((error: unknown) => {
    throw fetchError(error)
  })

  if (body.trim().length === 0) {
    throw new Error(`[getX509CertsByUrl] ${trustList} is empty`)
  }

  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    throw new Error(`[getX509CertsByUrl] ${trustList} is not valid JSON`)
  }

  if (!Array.isArray(data) || !data.every((entry): entry is string => typeof entry === 'string')) {
    throw new Error(`[getX509CertsByUrl] ${trustList} is not a JSON array of certificate strings`)
  }

  if (data.length === 0) {
    throw new Error(`[getX509CertsByUrl] ${trustList} is empty`)
  }

  logger.info(`[getX509CertsByUrl] fetched certificates count: ${data.length}`)

  return data
}

function handlePresentationAuthorization(
  agentContext: any,
  credentialConfiguration: any,
  authorization: any,
  holderBinding: any,
) {
  const trustedCertificates = agentContext.dependencyManager.resolve(X509ModuleConfig).trustedCertificates
  if (trustedCertificates?.length !== 1) {
    throw new Error(`Expected exactly one trusted certificate. Received ${trustedCertificates?.length}.`)
  }

  return {
    format: ClaimFormat.SdJwtDc,
    credentials: [
      {
        payload: {
          vct: credentialConfiguration.vct as string,
          authorized_user: authorization.accessToken.payload.sub,
        },
        holder: {
          method: 'jwk',
          jwk: holderBinding.keys[0].jwk,
        } as SdJwtVcHolderBinding,
        issuer: {
          method: 'x5c',
          x5c: trustedCertificates.map((cert: any) => X509Certificate.fromEncodedCertificate(cert)),
          issuer: 'ISSUER_HOST',
        },
      },
    ],
    type: 'credentials',
  } satisfies OpenId4VciSignSdJwtCredentials
}

function handleMsoMdocFormat(
  agentContext: any,
  credentialConfiguration: any,
  credential: any,
  holderBinding: any,
  issuerx509certificate?: string[],
) {
  if (!issuerx509certificate || issuerx509certificate.length === 0)
    throw new Error(
      `issuerx509certificate is not provided or empty for credential type ${OpenId4VciCredentialFormatProfile.MsoMdoc}`,
    )

  if (!credentialConfiguration.doctype) {
    throw new Error(`'doctype' not found in credential configuration,`)
  }

  // The document signer certificate comes first and signs with the given key. Any intermediate and root certificates
  // that follow go into the credential too, so a holder can build the chain up to a certificate it trusts instead of
  // needing the document signer's direct issuer in its trust list.
  const parsedChain = issuerx509certificate.map((encodedCertificate) =>
    X509Service.parseCertificate(agentContext, { encodedCertificate }),
  )
  const parsedCertificate = parsedChain[0]

  parsedCertificate.publicJwk.keyId = credential.signerOptions.keyId
  const updatedNamespaces = processIsoImages(credential.payload.namespaces)
  credential.payload.namespaces = updatedNamespaces
  return {
    type: 'credentials',
    format: ClaimFormat.MsoMdoc,
    credentials: holderBinding.keys.map((holderBindingDetails: any) => ({
      issuerCertificate: (parsedChain.length > 1 ? parsedChain : parsedCertificate) as any,
      holderKey: holderBindingDetails.jwk,
      ...credential.payload,
      validityInfo: buildMdocValidityInfo(credential.payload.validityInfo),
      docType: credentialConfiguration.doctype,
    })),
  } satisfies OpenId4VciSignMdocCredentials
}

function handleSdJwtDcFormat(
  agentContext: any,
  credentialConfiguration: any,
  credentialConfigurationId: string,
  credential: any,
  credentialPayload: any,
  holderBinding: any,
  issuerDidVerificationMethod?: string,
  issuerx509certificate?: string[],
  issuerDidX5c?: X509Certificate[],
) {
  const disclosureFramePayload =
    credential.disclosureFrame && Object.keys(credential.disclosureFrame).length > 0 ? credential.disclosureFrame : {}
  // The first certificate is the issuer's own and signs with the given key. Any intermediate and root certificates that
  // follow go into the credential too, so a holder can build the chain up to a certificate it trusts instead of needing
  // the issuer's direct issuer in its trust list.
  let parsedChain: any[] | undefined
  if (!issuerDidVerificationMethod && issuerx509certificate && issuerx509certificate.length > 0) {
    parsedChain = issuerx509certificate.map((encodedCertificate) =>
      X509Service.parseCertificate(agentContext, { encodedCertificate }),
    )
    parsedChain[0].publicJwk.keyId = credential.signerOptions.keyId
  } else if (!issuerDidVerificationMethod) {
    throw new Error(`issuerx509certificate is not provided for credential ${credentialConfigurationId}`)
  }
  return {
    format: ClaimFormat.SdJwtDc,
    credentials: holderBinding.keys.map((binding: any) => ({
      payload: credentialPayload[0]?.payload,
      holder:
        binding.method === 'did'
          ? ({
              method: 'did' as const,
              didUrl: binding.didUrl,
            } as SdJwtVcHolderBinding)
          : ({
              method: 'jwk' as const,
              jwk: binding.method === 'jwk' ? binding.jwk : {},
            } as SdJwtVcHolderBinding),
      issuer: issuerDidVerificationMethod
        ? {
            method: 'did',
            didUrl: issuerDidVerificationMethod,
            // For did:x509 the chain goes in the x5c header next to the kid: it is what a verifier resolves the DID with
            ...(issuerDidX5c && { x5c: issuerDidX5c }),
          }
        : {
            method: 'x5c',
            x5c: parsedChain,
          },
      disclosureFrame: disclosureFramePayload,
    })),
    type: 'credentials',
  } satisfies OpenId4VciSignSdJwtCredentials
}

function isSdJwtFormat(format: string) {
  return format === OpenId4VciCredentialFormatProfile.SdJwtDc || format === OpenId4VciCredentialFormatProfile.SdJwtVc
}

/** The certificate chain stored with a did:x509 imported into the agent (leaf first), as Credo certificates. */
async function getDidX509Certificates(agentContext: AgentContext, did: string): Promise<X509Certificate[]> {
  const chain = await getStoredX509Chain(did, agentContext)
  if (!chain) {
    throw new Error(`No certificate chain is stored for ${did}, import it first with POST /dids/x509/import`)
  }
  return chain
    .split(',')
    .map((certificate) =>
      X509Certificate.fromEncodedCertificate(Buffer.from(certificate, 'base64url').toString('base64')),
    )
}

installOpenId4VciV2LdpSigning()
installOpenId4VpV2Ldp()
installRevokedCredentialSessionState()

async function handleW3cCredentialFormat(
  agentContext: AgentContext,
  credentialConfiguration: any,
  credential: any,
  payload: any,
  holderBinding: any,
  issuerDidVerificationMethod: string | undefined,
) {
  if (credential.signerOptions.method === SignerMethod.X5c) {
    throw new Error(`X5c signing method is not supported for W3C VC formats (${credentialConfiguration.format})`)
  }

  const context = payload?.['@context']
  let contextArray: any[] = []
  if (Array.isArray(context)) {
    contextArray = context
  } else if (context) {
    contextArray = [context]
  }
  const isV2 = contextArray.includes(CREDENTIALS_CONTEXT_V2_URL) || !!payload?.validFrom || !!payload?.validUntil

  if (isV2) {
    const isLdpVc = credentialConfiguration.format === OpenId4VciCredentialFormatProfile.LdpVc
    const proofType = credential.proofType ?? DEFAULT_VCDM2_LDP_PROOF_TYPE
    if (isLdpVc && isLegacyV2ProofType(proofType)) {
      // Linked data signature asked for by the offer: signed by installOpenId4VciV2LdpSigning
      return {
        format: ClaimFormat.LdpVc,
        credentials: holderBinding.keys.map((binding: any) => ({
          verificationMethod: issuerDidVerificationMethod,
          credential: buildW3cCredential(binding, payload, credential, contextArray, true),
          proofType,
        })),
        type: 'credentials',
      }
    }

    // VCDM 2.0 is otherwise secured as a vc+jwt, or with a Data Integrity proof (eddsa-jcs-2022) for ldp_vc
    const v2Format =
      credentialConfiguration.format === OpenId4VciCredentialFormatProfile.LdpVc
        ? ClaimFormat.DiVc
        : ClaimFormat.JwtW3cVc
    const v2Signing = await getV2SigningOptions(agentContext, issuerDidVerificationMethod, v2Format)

    return {
      format: v2Format,
      credentials: holderBinding.keys.map((binding: any) => ({
        verificationMethod: issuerDidVerificationMethod,
        credential: buildW3cCredential(binding, payload, credential, contextArray, true),
        ...v2Signing,
      })),
      type: 'credentials',
    }
  }

  return {
    format:
      credentialConfiguration.format === OpenId4VciCredentialFormatProfile.LdpVc
        ? ClaimFormat.LdpVc
        : ClaimFormat.JwtVc,
    credentials: holderBinding.keys.map((binding: any) =>
      mapW3cCredentialBinding(
        binding,
        payload,
        credential,
        contextArray,
        issuerDidVerificationMethod,
        credentialConfiguration,
      ),
    ),
    type: 'credentials',
  }
}

/**
 * Signing options for a VCDM 2.0 credential: the JWS algorithm of the issuer key for a vc+jwt, and the
 * Data Integrity cryptosuite for a di_vc. Credo 0.7.4 only ships the eddsa-jcs-2022 cryptosuite.
 */
async function getV2SigningOptions(
  agentContext: AgentContext,
  verificationMethod: string | undefined,
  format: ClaimFormat.JwtW3cVc | ClaimFormat.DiVc,
): Promise<{ alg: string } | { cryptosuite: string }> {
  if (!verificationMethod) throw new Error('An issuer verification method is required to sign a VCDM 2.0 credential')
  const dids = agentContext.dependencyManager.resolve(DidsApi)
  const { publicJwk } = await dids.resolveVerificationMethodFromCreatedDidRecord(verificationMethod)

  if (format === ClaimFormat.JwtW3cVc) return { alg: publicJwk.signatureAlgorithm }

  const jwk = publicJwk.toJson() as { kty: string; crv?: string }
  if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519') return { cryptosuite: 'eddsa-jcs-2022' }
  throw new Error(
    `VCDM 2.0 ldp_vc credentials can only be signed with an Ed25519 issuer key, but the key is '${publicJwk.jwkTypeHumanDescription}'`,
  )
}

function mapW3cCredentialBinding(
  binding: any,
  payload: any,
  credential: any,
  contextArray: any[],
  issuerDidVerificationMethod: string | undefined,
  credentialConfiguration: any,
) {
  return {
    format:
      credentialConfiguration.format === OpenId4VciCredentialFormatProfile.LdpVc
        ? ClaimFormat.LdpVc
        : ClaimFormat.JwtVc,
    verificationMethod: issuerDidVerificationMethod,
    credential: buildW3cCredential(binding, payload, credential, contextArray, false),
  }
}

/** Puts the base context for the VC version first, keeping the other contexts in order. */
function orderW3cContext(contextArray: any[], isV2: boolean): any[] {
  const mainContext = isV2 ? CREDENTIALS_CONTEXT_V2_URL : CREDENTIALS_CONTEXT_V1_URL
  return [mainContext, ...contextArray.filter((c) => c !== mainContext)]
}

/** VCDM 2.0 uses validFrom/validUntil; VCDM 1.1 uses issuanceDate/expirationDate. */
function w3cValidityFields(payload: any, isV2: boolean): Record<string, string> {
  const fields: Record<string, string> = {}
  if (isV2) {
    fields.validFrom = payload.validFrom || payload.issuanceDate
    const validUntil = payload.validUntil || payload.expirationDate
    if (validUntil) fields.validUntil = validUntil
  } else {
    fields.issuanceDate = payload.issuanceDate
    if (payload.expirationDate) fields.expirationDate = payload.expirationDate
  }
  return fields
}

function setW3cSubjectIds(credInstance: any, subjectId: string | undefined): void {
  const subject = credInstance.credentialSubject
  if (!subject) return
  if (!Array.isArray(subject)) {
    subject.id = subjectId
    return
  }
  for (const item of subject) {
    if (item && typeof item === 'object') item.id = item.id || subjectId
  }
}

function buildW3cCredential(binding: any, payload: any, credential: any, contextArray: any[], isV2: boolean) {
  const bindingDidUrl = binding.method === 'did' ? (binding as any).didUrl : undefined
  const { credentialSubject: rawSubject, subjectId } = bindW3cCredentialSubject(
    payload.credentialSubject,
    bindingDidUrl,
  )

  const issuer = payload.issuer || credential.signerOptions.did
  const credentialJson: any = {
    '@context': orderW3cContext(contextArray, isV2),
    type: payload.type,
    issuer: isV2 && typeof issuer === 'string' ? { id: issuer } : issuer,
    credentialSubject: rawSubject,
    // Revocable offers inject a credentialStatus (e.g. a BitstringStatusListEntry) into the payload
    ...(payload.credentialStatus ? { credentialStatus: payload.credentialStatus } : {}),
    ...w3cValidityFields(payload, isV2),
  }

  const credInstance: any = isV2
    ? JsonTransformer.fromJSON(credentialJson, W3cV2Credential)
    : JsonTransformer.fromJSON(credentialJson, W3cCredential)
  setW3cSubjectIds(credInstance, subjectId)
  return credInstance
}

export { validateAuthConfig }
