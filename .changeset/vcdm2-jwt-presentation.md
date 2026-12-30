---
'agent-controller': patch
---

Present and verify VCDM 2.0 JWT (`vc+jwt`) credentials over OpenID4VP: a DCQL query with format `jwt_vc_json` now selects them as well as VCDM 1.1 JWT credentials, through patches to `@credo-ts/core` and `@credo-ts/openid4vc`. When a wallet holds both, the VCDM 1.1 credential is presented unless the holder or the query chooses the other. The verifier's Bitstring status check now also reads the credentials in `vp+jwt` and `vp+sd-jwt` presentations, and fails a W3C presentation whose credentials it cannot read instead of accepting it unchecked. Every Bitstring status entry of a credential is now checked, not only the first, so a second entry that is set can no longer be missed. `GET /openid4vc/verification-sessions/response/:id` returns the encoded form and JSON of `vp+jwt` and `vp+sd-jwt` presentations.
