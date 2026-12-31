---
'agent-controller': patch
---

`POST /agent/credential/verify` no longer reports these W3C credentials as valid: a VCDM 2.0 credential whose `credentialStatus` type is not supported, so revocation could not be checked, and a VCDM 2.0 credential with a `DataIntegrityProof` that is expired or not valid yet. Send `verifyCredentialStatus: false` to accept a credential whose status type is not supported. A `trustedIssuers` that is not a list of issuer DIDs now returns 400; before, `null` accepted every issuer. The status list of a JWT credential that names its issuer only in `iss` must now be issued by that issuer, as for other credentials.

`DELETE /openid4vc/holder/credential` now returns 404 instead of 500 when the credential does not exist.
