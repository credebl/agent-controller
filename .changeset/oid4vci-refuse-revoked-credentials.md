---
'agent-controller': patch
---

A credential that was revoked after it was offered is no longer issued. When the wallet requests it, the agent reads its status list entry and answers `credential_request_denied`; before, the credential was signed and returned already revoked. The other credentials of the offer can still be requested, and the session moves to `Error` only when every credential of the offer is revoked. If the status list can't be read, nothing is issued and the wallet gets `server_error`; the session stays open.
