import { BadRequestError } from '../errors/errors'

/**
 * Checks a caller supplied `trustedIssuers`. The verify endpoint's body is not validated by tsoa, and Credo treats
 * `null` like a missing list, which accepts every issuer.
 */
export function assertTrustedIssuerDids(trustedIssuers: unknown): void {
  // Only DIDs: a caller supplied x509 entry would replace the agent's certificate trust list
  if (
    trustedIssuers !== undefined &&
    !(
      Array.isArray(trustedIssuers) &&
      trustedIssuers.every(
        (issuer) => issuer?.method === 'did' && typeof issuer.issuance === 'string' && issuer.issuance.length > 0,
      )
    )
  ) {
    throw new BadRequestError('"trustedIssuers" must be an array of { "method": "did", "issuance": "<did>" }.')
  }
}
