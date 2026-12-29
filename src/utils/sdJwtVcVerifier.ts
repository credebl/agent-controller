import type { SdJwtVcVerifyCredentialOptions, SdJwtVcVerifyResponse } from '../controllers/types'
import type { AgentContext, SdJwtVcApi } from '@credo-ts/core'

import { BadRequestError } from '../errors/errors'

import { STATUS_LIST_DESTINATION_NOT_ALLOWED, withRestrictedStatusListFetches } from './statusListFetchPolicy'

/**
 * Failures that are safe to show a caller. Anything else can carry text from a server named in the credential,
 * such as the response body of a failed status list request, so it is only logged.
 */
const PUBLIC_ERRORS = [
  /^Verify Error: /,
  /^Invalid JWT as input$/,
  /^Invalid sd_hash in Key Binding JWT$/,
  /^Key Binding JWT not exist$/,
  /^The key binding JWT does not contain the expected (audience|nonce)$/,
  /^Keybinding is required/,
  /^Missing required claim keys: /,
  /^Signer did \S+ is not trusted/,
  /^No trusted certificates configured/,
  // The status list says the credential is revoked (or suspended)
  /^Status is not valid$/,
  new RegExp(`^${STATUS_LIST_DESTINATION_NOT_ALLOWED}$`),
]

/** An SD-JWT is `<issuer JWT>~<disclosure>~...~<optional KB-JWT>`, so unlike a JWT it always contains a `~`. */
export function isSdJwtCredential(credential: unknown): credential is string {
  return typeof credential === 'string' && credential.includes('~')
}

/**
 * Verifies an SD-JWT VC outside any exchange protocol. Credo checks the issuer signature, disclosures,
 * validity period, issuer trust, `status.status_list` and, only when `keyBinding` is given, the KB-JWT.
 */
export async function verifySdJwtVcCredential(
  agentContext: AgentContext,
  sdJwtVcApi: SdJwtVcApi,
  input: SdJwtVcVerifyCredentialOptions,
): Promise<SdJwtVcVerifyResponse> {
  assertValidOptions(input)
  const { credential, keyBinding, requiredClaimKeys, trustedIssuers, verifyCredentialStatus } = input
  const hasKeyBindingJwt = !credential.endsWith('~')

  try {
    const result = await withRestrictedStatusListFetches(() =>
      sdJwtVcApi.verify({
        compactSdJwtVc: credential,
        keyBinding,
        requiredClaimKeys,
        trustedIssuers,
        disableStatusValidation: verifyCredentialStatus === false,
      }),
    )
    const { isValid } = result

    return {
      isValid,
      verified: isValid,
      keyBinding: { present: hasKeyBindingJwt, verified: isValid && keyBinding !== undefined },
      // Claims of a credential that failed verification are withheld so a caller cannot rely on them
      ...(result.isValid
        ? { header: result.sdJwtVc.header, claims: result.sdJwtVc.prettyClaims }
        : { error: toPublicError(agentContext, result.error) }),
    }
  } catch (error) {
    // Credo throws, rather than returning a result, for disclosures it cannot decode
    return {
      isValid: false,
      verified: false,
      keyBinding: { present: hasKeyBindingJwt, verified: false },
      error: toPublicError(agentContext, error as Error),
    }
  }
}

function toPublicError(agentContext: AgentContext, error: Error): string {
  agentContext.config.logger.debug(`[verifySdJwtVcCredential] ${error.message}`)
  return PUBLIC_ERRORS.some((pattern) => pattern.test(error.message)) ? error.message : 'SD-JWT VC verification failed'
}

// The request body is not validated by tsoa, so everything that reaches Credo is checked here
function assertValidOptions({
  keyBinding,
  requiredClaimKeys,
  trustedIssuers,
  verifyCredentialStatus,
}: SdJwtVcVerifyCredentialOptions) {
  if (verifyCredentialStatus !== undefined && typeof verifyCredentialStatus !== 'boolean') {
    throw new BadRequestError('"verifyCredentialStatus" must be a boolean.')
  }
  // An empty nonce makes the SD-JWT library skip the KB-JWT signature check while still comparing its claims
  if (keyBinding !== undefined && (!isNonEmptyString(keyBinding?.audience) || !isNonEmptyString(keyBinding?.nonce))) {
    throw new BadRequestError('"keyBinding" requires a non-empty "audience" and "nonce".')
  }
  if (
    requiredClaimKeys !== undefined &&
    !(Array.isArray(requiredClaimKeys) && requiredClaimKeys.every(isNonEmptyString))
  ) {
    throw new BadRequestError('"requiredClaimKeys" must be an array of claim names.')
  }
  // Only DIDs: a caller supplied x509 entry would replace the agent's certificate trust list
  if (
    trustedIssuers !== undefined &&
    !(
      Array.isArray(trustedIssuers) &&
      trustedIssuers.every((issuer) => issuer?.method === 'did' && isNonEmptyString(issuer.issuance))
    )
  ) {
    throw new BadRequestError('"trustedIssuers" must be an array of { "method": "did", "issuance": "<did>" }.')
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}
