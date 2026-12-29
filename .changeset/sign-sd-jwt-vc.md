---
'agent-controller': minor
---

`POST /agent/credential/sign?dataTypeToSign=sdJwt&storeCredential=false` signs an SD-JWT VC without an exchange protocol and returns it as `{ "credential": "<compact SD-JWT VC>" }`. The body takes `verificationMethod` (the signing key, whose DID becomes `iss`), `payload` with `vct` and the claims, and optionally `disclosureFrame` (the claims a holder can withhold) and `holder` (the DID key to bind to). The result can be checked with `POST /agent/credential/verify`. The `storeCredential` query parameter is required and must be `false`: storing is not supported for this type.
