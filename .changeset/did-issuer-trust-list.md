---
'agent-controller': minor
---

**DID issuer trust list.** With `TRUST_LIST_DIDS_ENABLED=true`, DID-signed credentials are only accepted when the issuer DID is trusted: listed under `dids` in the `TRUST_LIST_URL` JSON (NoAuth, which may now be `{ "certificates": [...], "dids": [...] }`; the plain certificate array still works), or verified by the trust service at `TRUST_SERVICE_DID_VERIFY_URL` (`POST /api/dids/verify`, ClientAuth). It applies to every credential the agent verifies (`/agent/credential/verify`, OpenID4VP presentations, OID4VCI and DIDComm credentials it receives) in all formats: `ldp_vc` (VCDM 1.1 and 2.0), `jwt_vc_json`, `vc+sd-jwt` and `dc+sd-jwt`. When the trust list cannot be read, or has no `dids`, DID-signed credentials are rejected; `ALLOW_TRUST_LIST_FALLBACK=true` skips the check outside production only. Off by default, so nothing changes until the flag is set. X.509 trust is unchanged.
