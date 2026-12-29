---
'agent-controller': patch
---

`POST /agent/credential/verify` now answers `Status is not valid` for a revoked SD-JWT VC, instead of the generic `SD-JWT VC verification failed`.
