---
'agent-controller': patch
---

`POST /agent/credential/verify` now verifies an SD-JWT VC passed as a compact string in `credential`, without an exchange protocol. Optional `keyBinding`, `requiredClaimKeys`, `trustedIssuers` and `verifyCredentialStatus` control the checks.

The status list of such a credential is fetched only from `STATUS_LIST_SERVER_URL` or `STATUS_LIST_ALLOWED_ORIGINS`, without following redirects. Errors that could carry text from another server are logged and returned as a generic message.
