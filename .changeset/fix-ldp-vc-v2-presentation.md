---
'agent-controller': patch
---

Support OpenID4VP presentation of VCDM 2.0 `ldp_vc` credentials over DCQL: the holder matches stored VCDM 2.0 credentials and presents them in a signed VCDM 2.0 `ldp_vp`, and the verifier verifies such presentations. Credo's DCQL and verifier code only handle VCDM 1.1 JSON-LD credentials, so those steps are wrapped.
