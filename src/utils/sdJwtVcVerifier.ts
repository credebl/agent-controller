import type { SdJwtVcVerifyCredentialOptions, SdJwtVcVerifyResponse } from '../controllers/types'
import type { AgentContext, SdJwtVcApi } from '@credo-ts/core'

import { BadRequestError } from '../errors/errors'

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
    const result = await sdJwtVcApi.verify({
      compactSdJwtVc: credential,
      keyBinding,
      requiredClaimKeys,
      trustedIssuers,
      disableStatusValidation: verifyCredentialStatus === false,
    })
    const { isValid } = result

    return {
      isValid,
      verified: isValid,
      keyBinding: { present: hasKeyBindingJwt, verified: isValid && keyBinding !== undefined },
      // Claims of a credential that failed verification are withheld so a caller cannot rely on them
      ...(result.isValid
        ? { header: result.sdJwtVc.header, claims: result.sdJwtVc.prettyClaims }
        : { error: result.error.message }),
    }
  } catch (error) {
    // Credo throws, rather than returning a result, for disclosures it cannot decode
    agentContext.config.logger.debug(`[verifySdJwtVcCredential] ${(error as Error).message}`)
    return {
      isValid: false,
      verified: false,
      keyBinding: { present: hasKeyBindingJwt, verified: false },
      error: (error as Error).message,
    }
  }
}

// The request body is not validated by tsoa, so everything that reaches Credo is checked here
function assertValidOptions({ keyBinding, requiredClaimKeys, trustedIssuers }: SdJwtVcVerifyCredentialOptions) {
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
