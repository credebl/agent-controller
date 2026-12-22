---
'agent-controller': patch
---

`POST /openid4vc/issuance-sessions/{issuanceSessionId}/revoke` now returns 400 for a request body that is not JSON. Before, such a body was ignored and every credential of the session was revoked. The API schema also limits `entries` to 1 to 100 items, and `credentialSupportedId` in the response is now optional, because older sessions may not have it.
