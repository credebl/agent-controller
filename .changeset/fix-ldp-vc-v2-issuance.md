---
'agent-controller': patch
---

Fix VCDM 2.0 (`version: 'v2.0'`) `ldp_vc` OID4VCI issuance failing with "context must be an array of strings or objects, where the first item is the verifiable credential context URL": the issuer now signs these credentials with the Data Integrity signer instead of Credo's VCDM 1.1-only `W3cCredentialService`.
