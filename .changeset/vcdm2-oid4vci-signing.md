---
'agent-controller': patch
---

Sign VCDM 2.0 (`version: 'v2.0'`) OID4VCI credentials with Credo's VCDM 2.0 service, as proposed upstream for `@credo-ts/openid4vc`: `ldp_vc` gets a W3C Data Integrity proof (`eddsa-jcs-2022`, Ed25519 issuer keys) and `jwt_vc_json-ld` is issued as a `vc+jwt`. Previously `jwt_vc_json-ld` v2.0 offers failed with `server_error` and `ldp_vc` v2.0 credentials used the legacy Ed25519 signature suites. The holder verifies and stores both. Adds the `test:oid4vci-v2` smoke test.
