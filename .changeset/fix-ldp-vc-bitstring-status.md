---
'agent-controller': patch
---

Fix VCDM 1.1 JSON-LD (`ldp_vc`) credentials losing their `credentialStatus` entry: revocable OID4VCI offers now embed the `BitstringStatusListEntry` in the issued credential, and `/agent/credential/sign` keeps its `statusPurpose`, `statusListIndex` and `statusListCredential` fields so revocation can be checked.
