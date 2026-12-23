# Post-quantum signatures (ML-DSA): preview

> **Preview.** Off by default. Turning it on changes nothing for existing keys, DIDs or credentials: ES256, EdDSA and
> the other classical algorithms stay the default, and ML-DSA is only used where a request asks for it. The API,
> the DID encodings and the Data Integrity suite may change before general availability, because some of the
> standards they follow are still drafts (see [Standards status](#standards-status)).

The agent can create ML-DSA keys ([FIPS 204](https://csrc.nist.gov/pubs/fips/204/final), the NIST post-quantum
signature standard), publish them in DIDs, and issue, hold, present and verify credentials signed with them.

## Enable it

```sh
PQC_PREVIEW_ENABLED=true
```

With the flag unset or `false`, every ML-DSA request fails with:

> ML-DSA (post-quantum) signatures are a preview feature. Set PQC_PREVIEW_ENABLED=true to enable them.

You need Node.js 24.7 or later (OpenSSL 3.5+). The container image uses Node.js 26.14 LTS.

## What works

| Area                                | ML-DSA support                                                                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Key types                           | `ML-DSA-44`, `ML-DSA-65`, `ML-DSA-87`; JWK `kty: "AKP"` ([RFC 9964](https://www.rfc-editor.org/rfc/rfc9964))                                                                          |
| `did:key`                           | Multikey with a base64url (`u…`) multibase                                                                                                                                            |
| `did:web`                           | `JsonWebKey2020` with an AKP key                                                                                                                                                      |
| `did:jwk`                           | AKP JWK                                                                                                                                                                               |
| SD-JWT VC (`dc+sd-jwt`)             | issuer signature, holder key binding (KB-JWT)                                                                                                                                         |
| W3C VCDM 2.0 `vc+jwt`               | issuer signature                                                                                                                                                                      |
| W3C Data Integrity                  | `mldsa44-jcs-2024` cryptosuite (`di_vc`), ML-DSA-44 only                                                                                                                              |
| OID4VCI                             | issuer metadata, credential signing, holder proof of possession                                                                                                                       |
| OID4VP                              | presentation (KB-JWT) and verification                                                                                                                                                |
| Status lists                        | Token Status List (`statuslist+jwt`) is signed and revoked with the issuer's ML-DSA key. W3C Bitstring Status List is refused with a clear error: its JSON-LD suites are Ed25519 only |
| KMS: Node                           | create, import, sign, verify                                                                                                                                                          |
| KMS: OpenBao Transit                | create, sign; verification is local (OpenBao 2.7+, `OPENBAO_MLDSA_ENABLED=true`)                                                                                                      |
| KMS: Askar                          | not supported: Askar has no ML-DSA keys                                                                                                                                               |
| mdoc / ISO 18013-5                  | **not supported**: the standard allows only ECDSA and EdDSA, so X.509 document signer certificates and COSE refuse ML-DSA keys                                                        |
| JSON-LD `ldp_vc` (2018/2020 suites) | not supported: those suites are Ed25519 only                                                                                                                                          |

## Create an ML-DSA DID

`POST /dids` accepts three new `keyType` values: `ml-dsa-44`, `ml-dsa-65` and `ml-dsa-87`.

```json
{ "method": "key", "keyType": "ml-dsa-65" }
```

```json
{ "method": "web", "domain": "issuer.example.com", "keyType": "ml-dsa-65", "seed": "<exactly 32 bytes>" }
```

- Without a `seed`, a random key is generated. It goes to OpenBao when `OPENBAO_MLDSA_ENABLED=true` and
  `OPENBAO_DID_KEY_ENABLED=true`, and to the Node KMS otherwise.
- With a `seed`, the key pair is derived from it (FIPS 204 key generation from a 32 byte seed), so the same seed gives
  the same DID. The seed must be exactly 32 bytes.
- An existing ML-DSA key can be imported for a new `did:key` or `did:web` as an AKP private JWK (`kty`, `alg`, `pub`,
  `priv`) or a PKCS#8 PEM, through the encrypted key import (`POST /dids/import/session`). An externally hosted
  `did:web` document with ML-DSA `JsonWebKey2020` verification methods can be imported with `POST /dids/web/import`.
  Imported ML-DSA keys go to the Node KMS.

Which variant to use:

| Algorithm | NIST category | Public key | Signature  | Typical use                                      |
| --------- | ------------- | ---------- | ---------- | ------------------------------------------------ |
| ML-DSA-44 | 2             | 1312 bytes | 2420 bytes | holder keys; the only one for `mldsa44-jcs-2024` |
| ML-DSA-65 | 3             | 1952 bytes | 3309 bytes | issuer keys (a reasonable default)               |
| ML-DSA-87 | 5             | 2592 bytes | 4627 bytes | long-lived roots, when size matters less         |

## Issue and verify

Nothing extra is needed once the issuer DID has an ML-DSA key: credentials signed with it use the matching `alg`.

- **OID4VCI issuer metadata:** list the algorithm in `credential_signing_alg_values_supported` (for example
  `["ML-DSA-65"]`) and, to accept ML-DSA holder keys, in `proof_types_supported.jwt.proof_signing_alg_values_supported`.
- **Holder:** ML-DSA is never picked automatically. Ask for it when requesting a credential with a new key:
  `"binding": { "didMethod": "did:jwk", "signatureAlgorithm": "ML-DSA-44" }` (or `did:key`).
- **Data Integrity:** request the cryptosuite explicitly: `"cryptosuite": "mldsa44-jcs-2024"`, with an ML-DSA-44
  verification method.

## Interoperability and sizes

Everything the agent signs (SD-JWT VC, KB-JWT, Data Integrity proofs, did:key encoding, seed key generation) has been
checked against `@noble/post-quantum`, an independent ML-DSA implementation, and the agent verifies credentials that
implementation signs (`bun run test:mldsa-interop`). It has not yet been tried with a third-party wallet or verifier.

Few wallets and verifiers accept ML-DSA today. Issue ML-DSA credentials to parties that you know accept them, and keep
classical keys for everything else. A DID can only have one key type per verification method; an issuer that needs to
serve both can use two DIDs.

ML-DSA keys and signatures are large. Measured with this agent:

| ML-DSA | `did:jwk` length | `did:key` length | SD-JWT VC, `did:jwk` issuer, one disclosable claim |
| ------ | ---------------- | ---------------- | -------------------------------------------------- |
| 44     | 2395 chars       | 1761 chars       | 7105 chars                                         |
| 65     | 3532 chars       | 2615 chars       | 9806 chars                                         |
| 87     | 4670 chars       | 3468 chars       | 13082 chars                                        |

QR codes, URL query parameters and HTTP headers that carry whole credentials or DIDs may hit length limits; prefer
`credential_offer_uri` and `request_uri` over inline values.

## OpenBao

OpenBao 2.7 and later have Transit key types `mldsa-44`, `mldsa-65` and `mldsa-87`. With

```sh
PQC_PREVIEW_ENABLED=true
OPENBAO_ENABLED=true
OPENBAO_MLDSA_ENABLED=true
```

new ML-DSA keys are created in Transit and never leave it. Transit signs the raw message (pure ML-DSA, no prehash,
empty context); signatures are verified locally. Notes:

- Older OpenBao versions do not know these key types: leave `OPENBAO_MLDSA_ENABLED` off for them, and ML-DSA keys go to
  the Node KMS.
- Do not rotate a Transit ML-DSA key that is published in a DID: Transit signs with the newest version, and the DID
  document carries the public key of the version it was created with.
- Importing an existing ML-DSA key into Transit is not supported; imported keys go to the Node KMS.

## Standards status

| Item                               | Status                                                                |
| ---------------------------------- | --------------------------------------------------------------------- |
| ML-DSA                             | Final: NIST FIPS 204 (2024)                                           |
| JOSE / JWK `AKP`, `alg` `ML-DSA-*` | Final: RFC 9964                                                       |
| ML-DSA in X.509                    | Final: RFC 9881 (not used by this preview for credentials)            |
| `did:key` multicodec for ML-DSA    | Draft: multicodec `0x1210`–`0x1212` are draft entries                 |
| `mldsa44-jcs-2024` Data Integrity  | Draft: W3C Quantum-Resistant Cryptosuites, First Public Working Draft |
| ML-DSA in ISO 18013-5 (mdoc)       | Not specified                                                         |

## How it is built

Credo-TS 0.7.4 has no ML-DSA support. This preview adds it through `patches/@credo-ts+core+0.7.4.patch`, which backports
the AKP JWK type and ML-DSA algorithms (adapted from credo-ts PR #3349), the `did:key` encoding and the
`mldsa44-jcs-2024` cryptosuite. The Node KMS backend uses `node:crypto` (`src/utils/kms/mlDsaNodeKms.ts`) and the
OpenBao backend extends the OpenBao adapter (`src/utils/kms/mlDsaOpenBaoKms.ts`). The flag lives in
`src/utils/pqcPreview.ts`.

## Tests

```sh
bun run test:mldsa-node-kms     # KMS, did:jwk, did:key, SD-JWT VC, vc+jwt, Data Integrity, mdoc refusal
bun run test:mldsa-oid4vc       # REST DID creation, OID4VCI issuance and OID4VP verification, all ML-DSA
bun run test:mldsa-key-import   # encrypted key import for did:key / did:web, POST /dids/web/import
bun run test:mldsa-status-list  # Token Status List create/revoke, Bitstring refusal
bun run test:mldsa-interop      # checks against @noble/post-quantum, an independent ML-DSA implementation
bun run test:mldsa-openbao      # needs an OpenBao 2.7+ dev server, see the file header
```
