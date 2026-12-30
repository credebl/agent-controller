---
'agent-controller': minor
---

`POST /openid4vc/holder/import-credential` stores a credential that the holder received outside OID4VCI and DIDComm, so it can be presented over OpenID4VP. It accepts a compact SD-JWT VC or a W3C JSON-LD credential (VCDM 1.1 and 2.0). The credential is verified first, and answered with `400` when its proof, validity period, status or trusted issuer check fails, or when it is bound to a holder key that is not in the wallet.

The OpenID4VP holder can now present an SD-JWT VC or `ldp_vc` credential without holder binding to a verifier whose DCQL query sets `require_cryptographic_holder_binding` to `false`. Before, this failed.
