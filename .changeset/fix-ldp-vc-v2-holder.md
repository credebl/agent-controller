---
'agent-controller': patch
---

Let the holder receive VCDM 2.0 (`version: 'v2.0'`) `ldp_vc` credentials: they are verified with the Data Integrity verifier and kept in a generic record, since Credo's holder only parses VCDM 1.1 JSON-LD credentials. They show up in `GET /openid4vc/holder/w3c-vcs` and can be removed with `DELETE /openid4vc/holder/credential`. Presenting them over OpenID4VP is not supported yet.
