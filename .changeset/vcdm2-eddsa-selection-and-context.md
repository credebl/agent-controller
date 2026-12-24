---
'agent-controller': patch
---

VCDM 2.0 credentials with an `eddsa-jcs-2022` proof:

- can be chosen with `selectedCredentials` in `POST /openid4vc/holder/accept-proof-request` for a DCQL request; this was rejected with 400
- verify when their `@context` contains an inline context object; a valid proof was reported as invalid

A revocable VCDM 2.0 credential offered without `version: 'v2.0'` no longer gets the VCDM 1.1 and status list contexts, which made signing with `Ed25519Signature2018`/`Ed25519Signature2020` fail with `server_error`.
