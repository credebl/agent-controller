---
'agent-controller': patch
---

Report an empty, non-JSON, or malformed `TRUST_LIST_URL` trust list with an error that names `TRUST_LIST_URL` instead of a raw `JSON.parse` error. Ship `trusted-certs.json` as an empty JSON array (`[]`) rather than a 0-byte file.
