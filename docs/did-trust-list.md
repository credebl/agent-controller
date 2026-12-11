# DID issuer trust list

By default the agent accepts any credential whose signature verifies, whatever DID signed it. Certificate-signed
credentials (`x5c`, `did:x509`) already have to chain to a trusted root through `TRUST_LIST_URL` / the trust service.
The DID issuer trust list adds the same check for DID-signed credentials: the issuer DID must be trusted.

## Turning it on

| Variable                       | Meaning                                                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `TRUST_LIST_DIDS_ENABLED=true` | Enforce the DID trust list. Unset or any other value: DID issuers are not checked.                                     |
| `TRUST_LIST_URL`               | NoAuth: the trust list JSON (below). ClientAuth: unchanged, used for certificates.                                     |
| `TRUST_SERVICE_DID_VERIFY_URL` | ClientAuth only, required with the flag: the trust service's `POST /api/dids/verify`.                                  |
| `ALLOW_TRUST_LIST_FALLBACK`    | `true` skips the DID check when the trust list can't be read, **outside production**.                                  |
| `TRUST_LIST_HOLDER_POLICY`     | `prompt` (default): store an untrusted credential and let the holder accept/reject it. `reject`: refuse it at receipt. |

### NoAuth: trust list JSON

`TRUST_LIST_URL` may return either form:

```json
["-----BEGIN CERTIFICATE-----..."]
```

```json
{
  "certificates": ["-----BEGIN CERTIFICATE-----..."],
  "dids": ["did:web:issuer.example.com", "did:key:z6Mk..."]
}
```

The array form is the original certificate-only list; it still works for X.509. A DID URL in `dids` (with `#key-1`) is
reduced to its DID. Entries that are not DIDs are ignored and logged.

### ClientAuth: trust service

For each DID-signed credential the agent sends `POST TRUST_SERVICE_DID_VERIFY_URL` with
`{ "did": "<issuer DID>", "tenantId": "<tenant id>" }` and the platform token, and trusts the issuer when the answer is
`{ "verified": true }`. A dedicated agent sends no `tenantId`; a tenant sends its id without Credo's `tenant-` prefix.
This is the `trust-service` 0.2.0 contract; register issuer DIDs there with `POST /api/dids`.

`TRUST_SERVICE_TOKEN_URL` is the platform token endpoint, not Keycloak directly: the agent posts
`{ "clientId": "...", "clientSecret": "..." }` and reads `data.access_token` from the answer. With a dedicated agent the
client id is the organisation's client; with a multi-tenant agent it is the shared trust-service client, whose tokens
carry no organisation, so the service resolves the organisation from `tenantId`. A dedicated agent sends no `tenantId`.

## Behaviour

Verification (the agent as verifier, `POST /agent/credential/verify`, or an explicit trust check) is always strict:

| Situation (flag on)                                     | Verified DID-signed credential               |
| ------------------------------------------------------- | -------------------------------------------- |
| Issuer DID is listed / verified                         | accepted                                     |
| Issuer DID is not listed / not verified                 | rejected: `Signer did <did> is not trusted`  |
| `dids` is an empty array                                | rejected (trust no DID)                      |
| Trust list has no `dids` (e.g. the array form)          | rejected, logged as a configuration error    |
| Trust list / trust service unreachable or failing       | rejected                                     |
| Same, with `ALLOW_TRUST_LIST_FALLBACK=true`, not prod   | accepted, with a warning                     |
| Same, with `ALLOW_TRUST_LIST_FALLBACK=true`, production | rejected (`NODE_ENV` `PROD` or `PRODUCTION`) |
| Flag off                                                | accepted, as before                          |

The fallback is stricter than the X.509 one on purpose: for certificates it falls back to the agent's own trusted
certificates, but for DIDs there is nothing to fall back to, so skipping the check would trust every DID.

A `trustedIssuers` list sent to `POST /agent/credential/verify` still takes precedence for that request.

### Receiving credentials (holder): accept or reject

The signature of a received credential is still verified. If it is valid but the issuer is not trusted, the wallet
does not throw the credential away: with `TRUST_LIST_HOLDER_POLICY=prompt` (the default) the credential is stored with
the issuer trust state, and the holder decides.

| Issuer trust while receiving | Stored as | Usable for presentation       |
| ---------------------------- | --------- | ----------------------------- |
| Trusted                      | accepted  | yes                           |
| Not trusted                  | pending   | only after the holder accepts |
| Cannot be checked            | pending   | only after the holder accepts |

The state is recorded in the credential tags (`issuerTrust`: `trusted` / `untrusted` / `unknown`, plus
`issuerTrustAccepted`). It is also returned as top-level `issuerTrust`, `issuerTrustAccepted` and `issuerTrustPending`
on paginated holder credential lists, on DIDComm credential APIs, and in DIDComm credential webhooks. Pending
credentials are excluded from automatic DCQL / Presentation Exchange selection, and presenting one explicitly is
rejected until it is accepted.

| Transport | Accept                                                                                       | Reject                                                                            |
| --------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| OID4VCI   | `POST /openid4vc/holder/credential/accept-trust` with `{ "credentialType", "credentialId" }` | `DELETE /openid4vc/holder/credential` with `{ "credentialType", "credentialId" }` |
| DIDComm   | `POST /didcomm/credentials/{credentialRecordId}/accept-trust`                                | `DELETE /didcomm/credentials/{credentialRecordId}`                                |

Accepting a DIDComm credential exchange accepts every credential it stored. Rejecting deletes the exchange and the
credentials it stored.

Set `TRUST_LIST_HOLDER_POLICY=reject` to keep the previous behaviour: an untrusted credential fails at receipt and is
not stored. Verifiers are never affected by this setting: a verifier still rejects a presentation from an untrusted
issuer until its own trust list trusts that issuer.

## What it covers

It is Credo's `getTrustedIssuersForVerification` hook, registered on the agent and inherited by tenants, so it applies
wherever the agent verifies a credential, as verifier or as holder:

- `POST /agent/credential/verify`
- OpenID4VP presentations (verifier)
- credentials received over OID4VCI and DIDComm (holder)

and to every format: `ldp_vc` VCDM 1.1 (Credo) and VCDM 2.0 (the controller's own verifier, which asks the same hook),
`ldp_vp` VCDM 2.0, `jwt_vc_json`, `vc+sd-jwt` and `dc+sd-jwt`.

It does not apply to:

- certificate-signed credentials (`x5c`, mdoc): the X.509 trust check is unchanged;
- DID-signed objects that are not credentials (signed authorization requests, client attestations, issuer metadata);
- Bitstring status list credentials, which Credo does not check against the issuer list either;
- AnonCreds credentials, which are trusted through their credential definition.

## Tests

`bun run test:did-trust-list` builds, then runs:

- `e2e/did-trust-list/didTrustList.probe.mjs`: signs each format with Credo and verifies it under every trust list
  state, NoAuth and ClientAuth (against a stand-in for the trust service), in memory;
- `e2e/did-trust-list/didTrustList.integration.test.ts`: starts a dedicated and a multi-tenant agent with
  `TRUST_LIST_DIDS_ENABLED=true` and signs and verifies over HTTP while the trust list changes.

Unit tests: `src/utils/__tests__/trustList.test.ts` and `src/utils/__tests__/trustServiceMatch.test.ts`.

The branch was also run against a real `trust-service` 0.2.0 (Keycloak-backed): a dedicated agent using the
organisation's client and a tenant of a multi-tenant agent using the shared trust-service client. Both accepted only
DIDs registered as active for their organisation's ecosystem, and rejected unregistered DIDs, inactive DIDs, and a
tenant whose id was not mapped to an organisation.
