---
'agent-controller': patch
---

The OpenID4VP verifier now checks the Bitstring Status List of W3C credentials (`ldp_vc` VCDM 1.1 and 2.0, `jwt_vc_json`, `jwt_vc_json-ld`) when it verifies a `direct_post` response: a revoked credential, or a status list that cannot be read, fails the presentation with the list and index in the error. Before, a revoked VCDM 2.0 `ldp_vc` verified, and a JWT or VCDM 1.1 credential with any `credentialStatus` always failed. Patches to `@credo-ts/openid4vc` (a `verifyW3cCredentialStatus` verifier option) and `@credo-ts/core` (JSON-LD presentations honour `verifyCredentialStatus`) make this possible.
