---
'agent-controller': patch
---

VCDM 2.0 JSON-LD presentations over OpenID4VP are now signed with a proof that fits the holder's key. Before, a credential with an `Ed25519Signature2018` or `Ed25519Signature2020` proof was always presented with `Ed25519Signature2018`, so verifiers rejected it unless the holder's key was an `Ed25519VerificationKey2018`. Holders with an `Ed25519VerificationKey2020` now use `Ed25519Signature2020`, and holders with a `JsonWebKey2020` or `Multikey` use `eddsa-jcs-2022`. A holder key that is not Ed25519 is refused with 400. Verifiers accept an `eddsa-jcs-2022` presentation of these credentials only from this version on, so upgrade verifiers before wallets.

The verifier no longer counts the signer of an invalid proof as the holder. Before, a presentation with one valid proof and a second, forged proof that named the credential's subject was accepted from someone who isn't the subject.
