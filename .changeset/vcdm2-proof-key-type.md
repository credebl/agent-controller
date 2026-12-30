---
'agent-controller': patch
---

The agent no longer signs VCDM 2.0 JSON-LD credentials with a proof that can't be verified. An offer that asks for `Ed25519Signature2018` with an issuer key published as `JsonWebKey2020` or `Multikey` is rejected with 400, and the error names the proof to use instead. Bitstring status lists of such an issuer are now signed with `eddsa-jcs-2022`, and the agent verifies that proof on status lists; before, they were signed with `Ed25519Signature2018` and always failed verification, so the issuer's revocable credentials did too. An existing list is signed again the next time a credential on it is revoked.
