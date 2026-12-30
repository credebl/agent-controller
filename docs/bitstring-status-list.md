# Bitstring Status List revocation

Agent Controller supports [W3C Bitstring Status List](https://www.w3.org/TR/vc-bitstring-status-list/) revocation for W3C JSON-LD credentials (`ldp_vc` and `jwt_vc_json-ld`, including VCDM 2.0). SD-JWT credentials continue to use the SD-JWT `status_list` mechanism.

## Configuration

| Variable                      | Purpose                                                                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `STATUS_LIST_SERVER_URL`      | Base URL of the status-list server. Required for revocable issuance and revocation.                                                           |
| `STATUS_LIST_API_KEY`         | Value sent as `x-api-key` to the status-list server.                                                                                          |
| `STATUS_LIST_DEFAULT_SIZE`    | Default size for SD-JWT status lists.                                                                                                         |
| `STATUS_LIST_ALLOWED_ORIGINS` | Optional comma-separated allowlist of status-list origins used during verification. The origin of `STATUS_LIST_SERVER_URL` is always allowed. |

Status-list verification fails closed if no origins are configured. A status list hosted on any other origin is rejected before it is fetched.

## Issuance

When a credential offer has `isRevocable: true`, the issuer creates or reuses a status list and adds a status entry to the credential:

- JSON-LD credentials receive `credentialStatus` with type `BitstringStatusListEntry`, purpose `revocation`, the status list URL and the zero-based index.
- SD-JWT credentials keep the existing `status_list` block.

An existing list is reused only when it is a revocation bitstring status list issued by the credential's issuer DID. Reusing an SD-JWT list or a list with another purpose/status size fails the offer before any credential is issued.

The issuance session stores `StatusListInfo` with the list id, index, issuer DID and, for bitstring lists, `mechanism: "bitstring"`. Revoking by session id uses that field to select the correct revoker.

## Revocation

DIDComm credentials can also be revoked directly:

```http
POST /didcomm/credentials/revoke
Content-Type: application/json

{
  "listId": "example-list",
  "index": 42,
  "issuerDid": "did:web:issuer.example"
}
```

The response is `{ "revoked": true, "listId": "...", "index": 42 }`. The caller's wallet must control `issuerDid`, and the fetched list's `issuer` must match it; otherwise the request returns HTTP 403 before anything is signed or sent. For OID4VCI sessions, use the existing session revocation endpoint; it dispatches to bitstring or SD-JWT revocation automatically.

Updates use the status-list server's `If-Match`/ETag protocol and retry conflicts (HTTP 412) a bounded number of times. Per-list locking serializes concurrent updates inside one controller process. Multiple controller instances still need to share or front the same status-list server; configure sticky routing for issuance sessions when notifications or per-session locks matter.

## Verification

`POST /agent/credential/verify` detects VCDM 1.1 and VCDM 2.0 credentials, verifies the signature with the matching Credo API, and then checks any bitstring status entry. The response adds:

- `verified`: both the signature and status verification passed.
- `revocation`: `{ checked, revoked, verified, statusListUri?, statusListIndex?, statusPurpose?, error? }`.

`isValid` is set to the same value as `verified`, so a valid signature over a revoked credential returns `isValid: false`. A credential with no bitstring status entry returns `checked: false`, `revoked: false`, `verified: true`.

OID4VC verification-session responses include an aggregated `revocation` summary with `checked`, `revoked`, `verified` and per-presentation/per-credential details. The summary is also stored on the verification session and returned by the stored-response endpoint, so a revoked or unverifiable credential cannot be retrieved later without its status outcome.

## Local checks

The following scripts are available:

- `bun run test:vc-jsonld` — VCDM 2.0 / `ldp_vc` signing and verification smoke checks.
- `bun run test:v1-status-roundtrip` — SD-JWT / VCDM 1.1 status-list round trip. This script fetches the legacy `https://w3id.org/vc/status-list/2021/v1` context, so it requires network access.
- `bun run test:bitstring-status-list` — integration check against a running status-list server. Set `STATUS_LIST_SERVER_URL` and `STATUS_LIST_API_KEY` first.

## Limitations

- The inline `credentials/v2` and `status/v1` contexts cannot be combined in one JSON-LD document when a status term is redefined as protected; keep status entries in credentials that use a compatible context set.
- `Ed25519Signature2018` needs an `Ed25519VerificationKey2018` and `Ed25519Signature2020` an `Ed25519VerificationKey2020`. The agent refuses to sign a VCDM 2.0 credential with any other combination.
- The status list credential is signed with the suite that matches the issuer's assertion method. An Ed25519 key published as another type, such as `JsonWebKey2020` or `Multikey`, signs it with `eddsa-jcs-2022`, so verifiers must support that cryptosuite. Bitstring status lists need an Ed25519 issuer key.
- Earlier versions signed the status lists of `JsonWebKey2020` and `Multikey` issuers with `Ed25519Signature2018`, which fails verification. Such a list is signed again, correctly, the next time a credential on it is revoked. Issuing more credentials does not sign it again.
- A status list credential outside its `validFrom` and `validUntil` period fails the status check, so credentials that use it are rejected. The lists that the agent creates have no `validUntil`.
- Only `statusSize: 1` bitstring lists are supported.
- Status-list index values must be non-negative safe integers inside the published list.
