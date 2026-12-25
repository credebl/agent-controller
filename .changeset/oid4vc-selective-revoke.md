---
'agent-controller': minor
---

`POST /openid4vc/issuance-sessions/{issuanceSessionId}/revoke` can revoke some credentials of an issuance session instead of all of them: send `{ "entries": [{ "listId", "index" }] }` (at most 100) and only the credentials at those status list entries are revoked, SD-JWT and W3C alike. Without a body every credential of the session is revoked, as before. An entry that is not part of the session, an empty list or a malformed entry returns 400 before anything is revoked. The response now lists what was revoked (`revoked: [{ credentialSupportedId, listId, index, mechanism }]`), and the status list entries of a new session are stored in the order of its credentials.
