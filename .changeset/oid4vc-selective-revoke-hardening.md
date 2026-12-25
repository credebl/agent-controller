---
'agent-controller': patch
---

`POST /openid4vc/issuance-sessions/{issuanceSessionId}/revoke` now returns 400 for a request body that is not JSON. Before, such a body was ignored and every credential of the session was revoked. The most `entries` one request may select is now set with the `REVOKE_MAX_ENTRIES` environment variable (default 100), the API schema rejects an empty list, and `credentialSupportedId` in the response is now optional, because older sessions may not have it.
