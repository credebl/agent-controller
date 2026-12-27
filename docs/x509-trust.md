# X.509 trust configuration

When the agent verifies a credential or a request that is signed with an X.509 certificate, such as an mdoc or an SD-JWT
VC with an `x5c` header, the certificate chain must lead to a certificate the agent trusts. This page describes where
the trusted certificates come from.

## Settings

| Setting                     | Purpose                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------- |
| `TRUST_SERVICE_AUTH_TYPE`   | `NoAuth` (default) reads a static trust list. `ClientAuth` asks a trust service about each chain. |
| `TRUST_LIST_URL`            | Required. `NoAuth`: URL of the trust list. `ClientAuth`: full URL of the match endpoint.          |
| `ALLOW_TRUST_LIST_FALLBACK` | `NoAuth` only. `true` allows the fallback described below in production.                          |
| `POST /x509/trusted`        | Adds a trusted certificate to the running agent. Only used by the fallback.                       |

## NoAuth: static trust list

`TRUST_LIST_URL` must return a JSON array of certificates (PEM or base64 encoded DER):

```json
["-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----"]
```

The agent reads the list for every verification. The `trusted-certs.json` in this repository is an empty array. It is a
placeholder that trusts nobody, so point `TRUST_LIST_URL` to your own list.

### Fallback to certificates trusted on the agent

If the list can't be used because it is unreachable, empty or invalid, the agent can use the certificates added with
`POST /x509/trusted` instead:

| Trust list       | `NODE_ENV`              | `ALLOW_TRUST_LIST_FALLBACK` | Certificates used               |
| ---------------- | ----------------------- | --------------------------- | ------------------------------- |
| Has certificates | any                     | any                         | The trust list only             |
| Can't be used    | not `PROD`/`PRODUCTION` | any                         | Those from `POST /x509/trusted` |
| Can't be used    | `PROD`/`PRODUCTION`     | `true`                      | Those from `POST /x509/trusted` |
| Can't be used    | `PROD`/`PRODUCTION`     | not `true`                  | None, verification fails        |

- The two sources are never combined. While the trust list has certificates, those added with `POST /x509/trusted` are
  ignored.
- If no certificate was added with `POST /x509/trusted`, verification fails with the trust list error.
- Certificates added with `POST /x509/trusted` are kept in memory. Add them again after a restart, and on every instance
  of the agent.
- Outside production the fallback can't be turned off, so set `NODE_ENV` correctly on production deployments.

## ClientAuth: trust service

The agent gets a token from `TRUST_SERVICE_TOKEN_URL` with `TRUST_SERVICE_CLIENT_ID` and `TRUST_SERVICE_CLIENT_SECRET`,
and sends the certificate chain to `TRUST_LIST_URL` with a `POST` request. The chain is trusted if the answer is
`{ "matched": true }`. There is no fallback: `ALLOW_TRUST_LIST_FALLBACK` and `POST /x509/trusted` have no effect.

## Errors

| Error contains                                                      | Meaning                                                                             |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `TRUST_LIST_URL is not a valid URL`                                 | Correct the value of `TRUST_LIST_URL`.                                              |
| `TRUST_LIST_URL (...) could not be fetched`                         | The server is unreachable or returned the HTTP status in the message.               |
| `TRUST_LIST_URL (...) is empty`                                     | The response has no content, or the array has no certificates.                      |
| `TRUST_LIST_URL (...) is not valid JSON`                            | The response is something else, for example an HTML page.                           |
| `TRUST_LIST_URL (...) is not a JSON array of certificate strings`   | The JSON has a different structure.                                                 |
| `No trusted certificate was found while validating the X.509 chain` | The list was read, but no certificate in it matches the chain. Add the issuer's CA. |

The URL in these errors has no credentials and no query string, because the error is saved on the verification session
and returned by the API.
