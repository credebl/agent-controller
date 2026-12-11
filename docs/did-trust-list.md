# DID issuer trust list

A credential can have a valid signature and still come from an issuer an ecosystem does not recognise. The DID issuer
trust list is the ecosystem's list of DIDs that are allowed to act as credential issuers. The agent enforces the list;
the ecosystem decides what is on it.

This page is the technical reference: configuration, trust-list formats, holder behaviour and APIs. For the governance
side, who decides what and how issuers are added or removed, see
[Issuer trust governance for ecosystems](issuer-trust-governance.md).

## What is checked, and when

Three checks are independent:

| Check               | Question                                                 | Controlled by                          |
| ------------------- | -------------------------------------------------------- | -------------------------------------- |
| Proof / signature   | Is the credential intact and signed by the key it names? | Credential format, KMS, DID resolution |
| Issuer trust        | Does the ecosystem recognise that issuer DID?            | `TRUST_LIST_DIDS_ENABLED` + trust list |
| Revocation / status | Is the credential still valid?                           | Status list (separate feature)         |

Issuer trust says nothing about the claims inside a credential. It says the DID belongs to an entity the ecosystem
recognises as an issuer. Revoking a credential, or removing an issuer, is a separate decision; see
[Revocation and removal](issuer-trust-governance.md#revocation-removal-and-suspension).

The list applies to DID-signed credentials:

- `ldp_vc` VCDM 1.1 (Credo) and VCDM 2.0 (the controller's own verifier, which asks the same hook)
- `ldp_vp` VCDM 2.0
- `jwt_vc_json`
- `vc+sd-jwt` and `dc+sd-jwt`

It does not apply to:

- certificate-signed credentials (`x5c`, `did:x509`, mdoc): the X.509 trust check is unchanged;
- DID-signed objects that are not credentials (signed authorization requests, client attestations, issuer metadata);
- Bitstring status list credentials;
- AnonCreds credentials, which are trusted through their credential definition.

## Turning it on

| Variable                       | Meaning                                                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `TRUST_LIST_DIDS_ENABLED=true` | Enforce the DID trust list. Unset or any other value: DID issuers are not checked.                                     |
| `TRUST_LIST_URL`               | NoAuth: the trust list JSON (below). ClientAuth: unchanged, used for certificates.                                     |
| `TRUST_SERVICE_DID_VERIFY_URL` | ClientAuth only, required with the flag: the trust service's `POST /api/dids/verify`.                                  |
| `ALLOW_TRUST_LIST_FALLBACK`    | `true` skips the DID check when the trust list can't be read, **outside production**.                                  |
| `TRUST_LIST_HOLDER_POLICY`     | `prompt` (default): store an untrusted credential and let the holder accept/reject it. `reject`: refuse it at receipt. |
| `TRUST_LIST_TIMEOUT_MS`        | Deadline for reading `TRUST_LIST_URL`; default `10000`. Also the fallback for `TRUST_SERVICE_TIMEOUT_MS`.              |
| `TRUST_SERVICE_TIMEOUT_MS`     | Deadline shared by token acquisition and the trust-service match; defaults to `TRUST_LIST_TIMEOUT_MS`, then `10000`.   |

The hook is registered on the agent and inherited by its tenants, so a multi-tenant agent enforces the same policy for
every tenant. The list is read per credential check; there is no cache. Keep the endpoint fast and highly available.

Existing credentials are not re-evaluated. A credential stored before the flag was enabled has no trust tags and stays
usable. Enabling the list changes what happens to credentials received from then on.

## Trust list sources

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

The array form is the original certificate-only list; it still works for X.509. For DID trust the object form with a
`dids` member is required.

- A DID URL (with `#key-1`) is reduced to its DID, which is what Credo compares.
- Entries that are not DIDs are ignored and logged.
- `"dids": []` means trust no DID.
- An object without `dids` is a configuration error when the flag is on: every DID is rejected and the reason is
  logged.

### ClientAuth: trust service

For each DID-signed credential the agent sends `POST TRUST_SERVICE_DID_VERIFY_URL` with:

```json
{ "did": "<issuer DID>", "tenantId": "<tenant id>" }
```

and the platform token, and trusts the issuer when the answer is `{ "verified": true }`. This is the `trust-service`
0.2.0 contract; register issuer DIDs there with `POST /api/dids` and keep them `active` for the organisation's
ecosystem.

`TRUST_SERVICE_TOKEN_URL` is the platform token endpoint, not Keycloak directly: the agent posts
`{ "clientId": "...", "clientSecret": "..." }` and reads `data.access_token` from the answer. With a dedicated agent the
client id is the organisation's client; with a multi-tenant agent it is the shared trust-service client, whose tokens
carry no organisation, so the service resolves the organisation from `tenantId`.

- A dedicated agent sends no `tenantId`.
- A tenant sends its id without Credo's `tenant-` prefix. The root context of a multi-tenant agent has no tenant id and
  cannot be verified; the agent fails before calling the trust service.
- The trust service expects the tenant id to be mapped to an organisation (`org_agents."tenantId"` → `"orgId"`).

## Verifier behaviour: always strict

When the agent verifies a credential, as verifier or on `POST /agent/credential/verify`, the list is strict. A
`trustedIssuers` list sent with the verify request still takes precedence for that request on VCDM 1.1 JSON-LD and JWT
credentials. For VCDM 2.0 JSON-LD credentials that are verified by the controller's own verifier (no `DataIntegrityProof`),
the endpoint rejects `trustedIssuers` instead of applying it, so the list cannot be overridden on that path.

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
certificates, but for DIDs there is nothing to fall back to, so skipping the check would trust every DID. Do not set it
in production.

## Holder behaviour: store, flag, then prompt

The signature of a received credential is still verified. If it is valid but the issuer is not trusted, the wallet does
not throw the credential away. With `TRUST_LIST_HOLDER_POLICY=prompt` (the default) the credential is stored with the
issuer trust state and the holder decides.

| Issuer trust while receiving | Stored as | Usable for presentation       |
| ---------------------------- | --------- | ----------------------------- |
| Trusted                      | accepted  | yes                           |
| Not trusted                  | pending   | only after the holder accepts |
| Cannot be checked            | pending   | only after the holder accepts |

The state is recorded in the credential tags:

| Tag                   | Values                              | Meaning                                                             |
| --------------------- | ----------------------------------- | ------------------------------------------------------------------- |
| `issuerTrust`         | `trusted` / `untrusted` / `unknown` | Result of the check while receiving the credential.                 |
| `issuerTrustAccepted` | `true` / `false`                    | `true` for trusted issuers and for credentials the holder accepted. |

`issuerTrustPending` is derived: `issuerTrust` is `untrusted` or `unknown` and `issuerTrustAccepted` is not `true`.
Credentials without the tag (received before the feature, or formats without a DID issuer such as mdoc) are not pending.

### Where the state is exposed

Paginated holder credential lists add top-level fields:

```json
{
  "issuerTrust": "untrusted",
  "issuerTrustAccepted": false,
  "issuerTrustPending": true
}
```

The same fields are added to DIDComm credential list/detail/form-data responses and to DIDComm credential webhooks and
websockets. Non-paginated OID4VCI holder lists return the raw records, so the state is in `tags` only. The fields are
omitted when the credential has no recorded state.

### Accept and reject

| Transport | Accept                                                                                       | Reject                                                                            |
| --------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| OID4VCI   | `POST /openid4vc/holder/credential/accept-trust` with `{ "credentialType", "credentialId" }` | `DELETE /openid4vc/holder/credential` with `{ "credentialType", "credentialId" }` |
| DIDComm   | `POST /didcomm/credentials/{credentialRecordId}/accept-trust`                                | `DELETE /didcomm/credentials/{credentialRecordId}`                                |

`credentialType` is `sd-jwt-vc`, `mso_mdoc` or `w3c-vc`. Accepting marks the credential accepted and returns its trust
summary. Rejecting deletes it. Accepting a DIDComm credential exchange accepts every credential it stored; rejecting
deletes the exchange and the credentials it stored. There is no un-accept: a holder who changes their mind rejects the
credential and requests it again.

### Presentation is gated

Pending credentials are excluded from automatic DCQL and Presentation Exchange selection. Presenting one explicitly is
rejected until it is accepted. This applies to both the OpenID4VP holder flows and DIDComm proofs. Accepting a
credential does not make a verifier trust its issuer: the verifier applies its own list.

Set `TRUST_LIST_HOLDER_POLICY=reject` to keep the previous behaviour: an untrusted credential fails at receipt and is not
stored. Verifiers are never affected by this setting.

## Rollout checklist

1. Publish the trust list in the ecosystem's normal change process and keep a dated copy (see the governance guide).
2. Enable `TRUST_LIST_DIDS_ENABLED=true` in a non-production agent with `TRUST_LIST_HOLDER_POLICY=prompt`.
3. Issue one credential per supported format from a listed and an unlisted issuer. Check that listed issuers verify,
   unlisted ones are stored as `untrusted`, and an unreachable list stores `unknown` instead of rejecting.
4. Check the holder APIs and webhooks return the trust fields, and that a pending credential cannot be presented.
5. Deploy to production with `ALLOW_TRUST_LIST_FALLBACK` unset. Monitor the agent log for trust-list fetch failures and
   a rising number of `unknown` credentials.
6. Decide the holder policy per ecosystem: `prompt` to let holders decide, `reject` to enforce the list at receipt.

## Tests

`bun run test:did-trust-list` builds, then runs:

- `e2e/did-trust-list/didTrustList.probe.mjs`: signs each format with Credo and verifies it under every trust list
  state, NoAuth and ClientAuth (against a stand-in for the trust service), in memory;
- `e2e/did-trust-list/didTrustList.integration.test.ts`: starts a dedicated and a multi-tenant agent with
  `TRUST_LIST_DIDS_ENABLED=true` and signs and verifies over HTTP while the trust list changes.

Unit tests: `src/utils/__tests__/trustList.test.ts`, `src/utils/__tests__/issuerTrust.test.ts` and
`src/utils/__tests__/trustServiceMatch.test.ts`.

The branch was also run against a real `trust-service` 0.2.0 (Keycloak-backed): a dedicated agent using the
organisation's client and a tenant of a multi-tenant agent using the shared trust-service client. Both accepted only
DIDs registered as active for their organisation's ecosystem, and rejected unregistered DIDs, inactive DIDs, and a
tenant whose id was not mapped to an organisation.
