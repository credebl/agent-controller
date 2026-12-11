/**
 * The issuer trust state recorded on a received credential.
 *
 * - `trusted`: the issuer DID is in the trust list / the trust service verified it, or the DID trust list is off.
 * - `untrusted`: the lookup succeeded and the issuer DID is not trusted.
 * - `unknown`: the lookup could not be made (trust service unreachable, trust list malformed, no tenant, ...).
 */
export type IssuerTrustState = 'trusted' | 'untrusted' | 'unknown'

/** Tag holding the {@link IssuerTrustState} of a stored credential. */
export const ISSUER_TRUST_TAG = 'issuerTrust'

/** Tag set to `'true'` once the holder has accepted a credential whose issuer is not trusted. */
export const ISSUER_TRUST_ACCEPTED_TAG = 'issuerTrustAccepted'
