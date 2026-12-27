---
'agent-controller': patch
---

`POST /agent/credential/verify` now verifies an SD-JWT VC passed as a compact string in `credential`, without an exchange protocol. Optional `keyBinding`, `requiredClaimKeys`, `trustedIssuers` and `verifyCredentialStatus` control the checks.
