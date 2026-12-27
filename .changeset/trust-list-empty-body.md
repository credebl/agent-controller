---
'agent-controller': patch
---

Name `TRUST_LIST_URL` in every trust list error, and say whether the list is unreachable, empty, not valid JSON or malformed, instead of a raw `JSON.parse` or `fetch` error. The URL in these errors has no credentials or query string. Ship `trusted-certs.json` as an empty JSON array (`[]`) rather than a 0-byte file, and document the X.509 trust settings in `docs/x509-trust.md`.
