# Importing a credential received from outside (OID4VP holder)

`POST /openid4vc/holder/import-credential` stores a credential that reached the holder some other way than OID4VCI or
DIDComm, for example by email, file or another API. Once stored, it is presented over OpenID4VP like any other
credential.

## Request

```json
{
  "credential": "eyJhbGciOi...~WyJz...~",
  "trustedIssuers": [{ "method": "did", "issuance": "did:web:issuer.example" }],
  "tags": { "reference": "order-42" }
}
```

| Field            | Meaning                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------- |
| `credential`     | Required. One of the formats below.                                                                      |
| `trustedIssuers` | Optional. Issuer DIDs to accept. Not supported for VCDM 2.0 with an `Ed25519Signature2018`/`2020` proof. |
| `tags`           | Optional. Stored with the credential, as in `request-credential`.                                        |

| Credential                     | Send as                                       | Response `format` |
| ------------------------------ | --------------------------------------------- | ----------------- |
| SD-JWT VC                      | the compact string as issued, ending with `~` | `dc+sd-jwt`       |
| W3C VCDM 1.1 JWT               | the compact JWT string                        | `jwt_vc_json`     |
| W3C JSON-LD (VCDM 1.1 and 2.0) | the JSON object with its `proof`              | `ldp_vc`          |

A W3C JWT must be signed with a DID key, and have a `vc` claim, `iss` and `nbf`. A VCDM 2.0 JWT (`vc+jwt`) is refused,
because a DCQL query cannot request one.

**Without `trustedIssuers`, a DID issuer is not checked against any list**: a valid signature of any DID is accepted.
An SD-JWT VC signed with a certificate must always chain to the agent's trust list.

## Response

```json
{
  "id": "3f1c9b7e-0a53-4a47-9b8c-2f6d1e7a9c10",
  "format": "dc+sd-jwt",
  "holderBinding": { "method": "did", "id": "did:key:z6Mk...#z6Mk..." },
  "record": {}
}
```

`id` is the credential id to use in `selectedCredentials`. `record` is the stored record.

## Holder binding

| `holderBinding.method` | The credential names                             | Can be presented to                                                    |
| ---------------------- | ------------------------------------------------ | ---------------------------------------------------------------------- |
| `did`                  | a DID (`cnf.kid`, `sub`, `credentialSubject.id`) | any verifier                                                           |
| `jwk`                  | a key (`cnf.jwk`)                                | any verifier                                                           |
| `none`                 | no holder                                        | a verifier that sets `require_cryptographic_holder_binding` to `false` |

The holder's private key must already be in the wallet, because a presentation is signed with it. Create or import the
DID before importing the credential. A `cnf.jwk` key is found when it belongs to one of the wallet's DIDs.

A credential without holder binding is sent as it is: an SD-JWT VC without a key binding JWT, and a `jwt_vc_json` or
`ldp_vc` as the credential itself, not in a presentation. Whoever has a copy can present it. Such a credential is presented through DCQL
only, and this agent's own verifier cannot request it, because Credo does not support
`require_cryptographic_holder_binding: false` there.

## Errors

These answer `400`, and nothing is stored:

- the proof is invalid, or the credential was changed;
- the credential is expired or not valid yet;
- the credential is revoked, or its status cannot be checked. Status lists are fetched only from
  `STATUS_LIST_SERVER_URL` and `STATUS_LIST_ALLOWED_ORIGINS`, so **add the external issuer's status list origin there**.
  For W3C credentials only `BitstringStatusListEntry` is supported;
- the issuer is not in `trustedIssuers`, or its certificate is not trusted;
- the holder key is not in this wallet, or the subject id is not a DID;
- a JSON-LD credential is bound to a DID whose first authentication key is not Ed25519, for example P-256. No
  presentation of it could be signed. The other formats accept such a key;
- the `vct` of the SD-JWT VC is not a non-empty string;
- the SD-JWT VC already has a key binding JWT;
- the format is not supported, for example a VCDM 2.0 JWT or an mdoc.

A request body of the wrong shape, such as `trustedIssuers: null`, answers `422`.

## Presenting it

1. `POST /openid4vc/holder/resolve-proof-request` with the verifier's `proofRequestUri` shows whether the credential
   matches.
2. `POST /openid4vc/holder/accept-proof-request` presents it. See
   [Choosing which credentials to present](oid4vp-credential-selection.md).
