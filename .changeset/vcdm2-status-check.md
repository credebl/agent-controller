---
'agent-controller': patch
---

VCDM 2.0 `ldp_vc` credentials now get their Bitstring Status List checked. OpenID4VP verification rejects a revoked VCDM 2.0 credential signed with `Ed25519Signature2018`, which before passed verification. `POST /agent/credential/verify` now verifies VCDM 2.0 credentials with a `DataIntegrityProof` (such as `eddsa-jcs-2022`) and checks their status, instead of failing with "Unsupported VCDM 2.0 proof type".
