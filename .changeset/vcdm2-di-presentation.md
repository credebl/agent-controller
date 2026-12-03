---
'agent-controller': patch
---

Present and verify VCDM 2.0 Data Integrity (`di_vc`) `ldp_vc` credentials over OpenID4VP with DCQL, through patches to `@credo-ts/core` and `@credo-ts/openid4vc` that mirror the upstream change. The OID4VC holder API now stores, lists, deletes and checks the holder binding of Credo's VCDM 2.0 credential records (`vc+jwt` and `di_vc`). VCDM 2.0 credentials with the legacy Ed25519 signature suites keep working through the existing wrappers.
