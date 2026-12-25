---
'agent-controller': patch
---

A VCDM 2.0 `ldp_vc` credential (offer `version: 'v2.0'`, or a payload with the `https://www.w3.org/ns/credentials/v2` context) in `POST /openid4vc/issuance-sessions/create-credential-offer` takes an optional `proofType`: `eddsa-jcs-2022` (W3C Data Integrity proof, the default), `Ed25519Signature2018` or `Ed25519Signature2020`. The legacy suites are signed by the agent's own VCDM 2.0 signer, as on `main` before this release. The offer is rejected with 400 when the proof can't be signed or verified with the issuer DID: a non-Ed25519 key, `Ed25519Signature2020` without an `Ed25519VerificationKey2020` verification method, or `Ed25519Signature2018` with one. `proofType` on any other format or on VCDM 1.1 is rejected as well.
