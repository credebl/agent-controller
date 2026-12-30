# Which keys can sign which credentials

Whether an issuer DID can sign a credential depends on the credential format, on the key itself, and for JSON-LD
credentials also on the `type` of the verification method in the DID document.

## Summary

| Verification method `type`     | Key     | JSON-LD, VCDM 1.1 (`ldp_vc`) | JSON-LD, VCDM 2.0 (`ldp_vc`)               | JWT VC | SD-JWT VC |
| ------------------------------ | ------- | ---------------------------- | ------------------------------------------ | ------ | --------- |
| `Ed25519VerificationKey2018`   | Ed25519 | `Ed25519Signature2018`       | `eddsa-jcs-2022` or `Ed25519Signature2018` | Yes    | Yes       |
| `Ed25519VerificationKey2020`   | Ed25519 | `Ed25519Signature2020`       | `eddsa-jcs-2022` or `Ed25519Signature2020` | Yes    | Yes       |
| `JsonWebKey2020` or `Multikey` | Ed25519 | No                           | `eddsa-jcs-2022` only                      | Yes    | Yes       |
| `JsonWebKey2020` or `Multikey` | P-256   | No                           | No                                         | Yes    | Yes       |

- **JSON-LD, VCDM 1.1** needs an `Ed25519VerificationKey2018` or `Ed25519VerificationKey2020` verification method, with
  the signature suite of the same year. An Ed25519 key published as `JsonWebKey2020` or `Multikey` is refused, even
  though the key itself is suitable.
- **JSON-LD, VCDM 2.0** uses `eddsa-jcs-2022` by default. It needs an Ed25519 key, and accepts any of the verification
  method types above.
- **JWT VC and SD-JWT VC** use the algorithm of the key (`EdDSA` for Ed25519, `ES256` for P-256), and accept any of the
  verification method types above.

There is no `JsonWebSignature2020` suite, and `EcdsaSecp256k1Signature2019` is not available for signing either.

## Which type a DID has

| DID                                                             | Verification method `type`                       |
| --------------------------------------------------------------- | ------------------------------------------------ |
| `did:key` with an Ed25519 key                                   | `Ed25519VerificationKey2018`                     |
| `did:web` created with `POST /dids/write`, Ed25519 key          | `Ed25519VerificationKey2018` (default) or `2020` |
| `did:web` created with `POST /dids/write`, EC or RSA key        | `JsonWebKey2020`                                 |
| `did:web` imported with `POST /dids/web/import`                 | As published in the imported document            |
| `did:x509` ([import a certificate chain as a DID](did-x509.md)) | `JsonWebKey2020`                                 |

To get a 2020 key on a new `did:web`, set `verificationMethodType` to `Ed25519VerificationKey2020` in `POST /dids/write`.

To issue VCDM 1.1 JSON-LD credentials from a `did:web` that is hosted by someone else, its document must publish the
Ed25519 key as a 2018 or 2020 verification method, with the matching `@context`:

| Verification method `type`   | `@context` in the DID document                     |
| ---------------------------- | -------------------------------------------------- |
| `Ed25519VerificationKey2018` | `https://w3id.org/security/suites/ed25519-2018/v1` |
| `Ed25519VerificationKey2020` | `https://w3id.org/security/suites/ed25519-2020/v1` |

## Choosing the proof

- `POST /agent/credential/sign?dataTypeToSign=jsonLd` signs VCDM 1.1 credentials. Set `proofType` to the suite that
  matches the verification method.
- `POST /openid4vc/issuance-sessions/create-credential-offer` takes an optional `proofType` on a VCDM 2.0 `ldp_vc`
  credential: `eddsa-jcs-2022` (default), `Ed25519Signature2018` or `Ed25519Signature2020`. OID4VCI issuance signs with
  the first verification method in the issuer's DID document.

A `proofType` that doesn't match the verification method is refused with `400` when the offer is created. For example,
`Ed25519Signature2018` can't be used with a `JsonWebKey2020` or `Multikey`: leave `proofType` out to use `eddsa-jcs-2022`.

A [Bitstring status list](bitstring-status-list.md) is a VCDM 2.0 credential too, and the agent picks its proof from the
issuer's verification method: the suite of the same year for a 2018 or 2020 key, `eddsa-jcs-2022` for any other type.

## Holder keys

When a wallet agent presents a VCDM 2.0 JSON-LD credential over OpenID4VP, the holder signs the presentation with the
key the credential was issued to. The holder's key type doesn't have to match the issuer's. The agent picks the proof:

| Credential proof                                 | Holder verification method   | Presentation proof     |
| ------------------------------------------------ | ---------------------------- | ---------------------- |
| `Ed25519Signature2018` or `Ed25519Signature2020` | `Ed25519VerificationKey2018` | `Ed25519Signature2018` |
| `Ed25519Signature2018` or `Ed25519Signature2020` | `Ed25519VerificationKey2020` | `Ed25519Signature2020` |
| `Ed25519Signature2018` or `Ed25519Signature2020` | Any other type               | `eddsa-jcs-2022`       |
| `eddsa-jcs-2022`                                 | Any type                     | `eddsa-jcs-2022`       |

The holder needs an Ed25519 key in every case. A credential issued to a holder with a P-256 key can't be presented as
JSON-LD.

A verifier agent older than 2.3.5, including its alpha releases up to 2.3.5-alpha.5, rejects a presentation that has an `eddsa-jcs-2022` proof but contains a
credential with an `Ed25519Signature2018` or `Ed25519Signature2020` proof. Upgrade verifiers first, or issue to a holder
DID with a 2018 or 2020 key, such as a `did:key`.

## Common errors

| Message                                                                                    | What to do                                                                        |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `Unsupported verification method type 'JsonWebKey2020' for proof type ...`                 | Use a 2018 or 2020 verification method, or issue as VCDM 2.0, JWT VC or SD-JWT VC |
| `Unsupported verification method type 'Ed25519VerificationKey2020' for proof type ...`     | Set `proofType` to `Ed25519Signature2020`                                         |
| `The requested proofType JsonWebSignature2020 is not supported`                            | Use a suite from the summary table                                                |
| `The '@context' of the verification method (key) MUST contain the context url ...`         | Add the context that matches the verification method type to the DID document     |
| `a VCDM 2.0 ldp_vc credential (...) needs an Ed25519 issuer key`                           | Use an Ed25519 issuer DID, or issue as JWT VC or SD-JWT VC                        |
| `... needs an Ed25519VerificationKey2018 verification method, but ... is a JsonWebKey2020` | Leave `proofType` out, or set it to `eddsa-jcs-2022`                              |
| `VCDM 2.0 ldp_vc credentials can only be presented with an Ed25519 holder key ...`         | Issue the credential to a holder DID with an Ed25519 key                          |
