# Issuer trust governance for ecosystems

This guide is for the people who run an ecosystem and for the organisations and wallet providers in it. It explains how
the DID issuer trust list becomes an ecosystem trust decision, who owns which part, and how holders should be treated
when a credential comes from an issuer the ecosystem does not recognise.

The technical contract is in [DID issuer trust list](did-trust-list.md). Read that page for environment variables,
trust-list formats and endpoint payloads.

## What the trust list is, and is not

The trust list is the ecosystem's answer to one question: **which DIDs may issue credentials that this ecosystem
recognises?**

It is:

- a governance instrument, owned by the ecosystem, not by an agent operator;
- a list of issuer DIDs, optionally published next to the trusted CA certificates in the same trust list;
- enforced by the agent on every DID-signed credential, at verification and at receipt;
- independent of credential revocation.

It is not:

- a statement that every credential from a listed issuer is true, current or well-formed;
- a replacement for signature verification, holder binding or status checks;
- a revocation list. Removing an issuer stops new credentials from being accepted; it does not invalidate credentials
  already stored in wallets. Use the status list for that;
- an identity proofing scheme by itself. The ecosystem still decides what evidence an issuer must provide to be listed.

## Roles and decisions

| Role                      | Owns                                                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Ecosystem lead            | The trust policy, the issuer list, additions/removals, review cadence, appeals and communication.           |
| Ecosystem member / issuer | A stable DID, proof of control, accurate metadata, status list support, incident contact, timely updates.   |
| Trust list operator       | Publishing the list or maintaining issuer records in the trust service, with an audit trail.                |
| Agent / platform operator | Enabling `TRUST_LIST_DIDS_ENABLED`, keeping the list endpoint available, monitoring `unknown` and failures. |
| Holder wallet provider    | Showing the trust state honestly, asking the holder, and enforcing the presentation gate.                   |
| Verifier                  | Deciding which issuers it accepts for its own checks, independently of the holder's wallet.                 |

A useful split is: the ecosystem decides **who is trusted**; the agent decides **what a trusted signature means
technically**; the holder decides **whether to keep a credential from an untrusted issuer**.

## Issuer onboarding runbook

### 1. Collect the evidence

At minimum, record:

| Field                    | Why                                                                |
| ------------------------ | ------------------------------------------------------------------ |
| Legal entity and country | Identifies who is accountable for the DID.                         |
| Issuer DID(s)            | The exact DIDs to list. DID URLs are reduced to their DID.         |
| DID method               | `did:web`, `did:key`, `did:jwk`, `did:x509` and so on.             |
| Proof of DID control     | A signed challenge or equivalent, checked by the ecosystem.        |
| Credential types         | What the issuer will issue (`ldp_vc`, `jwt_vc_json`, SD-JWT, ...). |
| Status list              | How the issuer revokes credentials; what holders should expect.    |
| Contact and escalation   | Who to reach during an incident or key rotation.                   |
| Review date              | When the listing is reviewed again.                                |

### 2. Verify control and scope

- Resolve the DID and confirm the key that will sign credentials.
- Check that the DID is not shared with another organisation or another ecosystem without a written arrangement.
- Confirm the credential types and the status-list mechanism.
- Confirm the issuer understands that removal does not revoke credentials already in wallets.

### 3. Record the decision

Keep one record per issuer, versioned with the list. A minimal template:

```text
Issuer:
DID(s):
Ecosystem:
Credential types:
Evidence of DID control:
Status list / revocation:
Decision: approved | rejected | suspended | removed
Effective from:
Review due:
Approved by:
Notes / conditions:
```

### 4. Publish

**NoAuth trust list.** Add the DID to the `dids` array of the JSON served at `TRUST_LIST_URL` and publish the new
version. Keep the previous versions in version control so the ecosystem can show what was trusted on any date. The
same JSON can carry the trusted certificates, so X.509 and DID trust stay in one artefact.

```json
{
  "certificates": ["-----BEGIN CERTIFICATE-----..."],
  "dids": ["did:web:issuer.example.com"]
}
```

**ClientAuth trust service.** Register the issuer DID with the trust service and keep its status `active` for the
organisation's ecosystem. The agent verifies one DID at a time, scoped to the tenant or organisation. A dedicated agent
uses the organisation's client; a multi-tenant agent uses the shared trust-service client and passes the tenant id, so
the tenant must be mapped to an organisation in the trust service.

### 5. Test before announcing

Issue a sample credential of each supported format from the listed DID and verify it in a non-production agent. Issue
one from an unlisted DID and confirm the holder receives it as pending rather than as a valid-but-silently-trusted
credential.

### 6. Announce

Tell members and wallet providers:

- which DIDs were added and from when;
- which credential types they issue;
- what holders will see if the issuer is later suspended;
- where to report a problem with a credential.

## Key rotation, suspension and removal

### Key rotation

DIDs should not change keys in place if the method does not allow it. Add the new DID to the trust list **before** the
issuer starts using it, keep the old DID listed while credentials signed with it may still be in circulation, and
remove it on a published schedule. Overlap is a governance decision, not an agent setting.

### Suspension

A suspended issuer is removed from the list or marked inactive in the trust service. From the next check:

- verifiers reject new presentations from that DID;
- holders receiving new credentials store them as `untrusted` and must decide;
- credentials already stored and accepted remain in wallets, and verifiers reject them.

Suspension is therefore not a recall. If the ecosystem needs a recall, it must also revoke the affected credentials
through their status list.

### Removal

Removal follows the same path as suspension, but is permanent until a new decision. Publish the effective date, the
reason at the level the ecosystem is comfortable sharing, and what holders should do with credentials they already
hold. Record the removal in the same decision log.

### Emergency removal

For a compromised or impersonated issuer:

1. Remove the DID from the list, or mark it inactive in the trust service.
2. Tell verifiers and wallet providers immediately; verifier checks are strict and take effect on the next request.
3. Start revocation of affected credentials if the issuer cooperates, or publish guidance if it does not.
4. Preserve the decision record and the evidence used.
5. Review how the DID was onboarded and whether the same gap affects other issuers.

### Revocation, removal and suspension

Do not conflate them:

| Action             | Effect on new receipts                | Effect on stored credentials               |
| ------------------ | ------------------------------------- | ------------------------------------------ |
| Remove from list   | Stored as `untrusted`, holder decides | Still in the wallet; verifiers reject them |
| Suspend in service | Same as removal                       | Same as removal                            |
| Revoke credential  | Credential fails the status check     | Still in the wallet but no longer valid    |

## What members must do

- Keep the DID resolvable and the signing keys available for the lifetime of the credentials.
- Publish and maintain a status list; tell holders how revocation works.
- Do not reuse one DID across ecosystems without agreement.
- Respond to key-compromise reports quickly.
- Tell the ecosystem before changing a DID, a key or a credential format.
- Do not ask holders to bypass a pending state. If a credential is pending, the correct fix is to get the issuer
  listed, not to talk the holder into accepting.

## Guidance for holder wallet providers

Cloud wallets, mobile wallets and wallet SDKs should present issuer trust as a **decision for the holder**, not as a
silent success or a hard failure. The agent controller already implements the storage and the presentation gate; the
wallet owns the words and the interaction.

### The three states

| State       | What it means                                                    | What the wallet should do                                          |
| ----------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| `trusted`   | The issuer is on the ecosystem's list.                           | Show the credential normally, with the issuer identified.          |
| `untrusted` | The check succeeded and the issuer is **not** on the list.       | Keep it, mark it unverified, and ask the holder to accept/reject.  |
| `unknown`   | The check could not be made (list or trust service unavailable). | Keep it, mark it unchecked, and ask; do not present it as trusted. |

The signature is valid in all three cases. Never describe an `untrusted` or `unknown` credential as forged or invalid;
describe the issuer as not recognised, or not checkable, by the ecosystem.

### Suggested wording

Use plain language and name the ecosystem:

- Trusted: "Issuer verified — this issuer is on the _\<ecosystem\>_ trust list."
- Untrusted: "Issuer not recognised — the credential is correctly signed, but _\<issuer\>_ is not on the
  _\<ecosystem\>_ trust list. Accept it only if you trust this issuer."
- Unknown: "Issuer could not be checked — the trust list was unavailable. You can accept the credential now and check
  again later, or reject it."

Buttons should be explicit: **Accept credential** and **Reject and delete**. Avoid a default that accepts, and avoid
using "OK" for both. If the wallet supports undo, explain that accepting is recorded on the credential and rejecting
deletes it.

### Integration contract

- **OID4VCI receipt.** The `request-credential` response returns the stored records with the trust state in `tags`
  (`issuerTrust`, `issuerTrustAccepted`); `issuerTrustPending` is derived. A paginated list call adds the three fields
  at the top level.
- **DIDComm receipt.** Subscribe to credential webhooks/websockets. The event carries the same three fields. Use
  `issuerTrustPending` as the trigger for the holder prompt.
- **Accept.** `POST /openid4vc/holder/credential/accept-trust` with `{ credentialType, credentialId }`, or
  `POST /didcomm/credentials/{credentialRecordId}/accept-trust`.
- **Reject.** `DELETE /openid4vc/holder/credential` with `{ credentialType, credentialId }`, or
  `DELETE /didcomm/credentials/{credentialRecordId}`.
- **Presentation.** Pending credentials are already excluded from automatic DCQL / Presentation Exchange selection, and
  explicit presentation is rejected until accepted. The wallet should not offer them as selectable until the holder
  accepts.
- **Multi-tenant.** Call the holder APIs with the tenant's token; acceptance is recorded for that tenant's wallet.
- **Batch receipts.** Group by issuer and ask once per issuer rather than once per credential. A DIDComm exchange may
  contain several credentials from the same issuer; accepting the exchange accepts all of them.

### Edge cases

- **A trusted issuer that is later removed.** Already accepted credentials stay in the wallet. Verifiers apply their
  own list, so the credential will be rejected at presentation. Do not silently delete it; show that the issuer is no
  longer recognised when the holder next uses it.
- **`unknown` at receipt.** Do not treat it as trusted. Offer accept/reject, and explain that the check can be retried
  by receiving the credential again or by the wallet administrator restoring the trust list.
- **Credentials received before the feature.** They have no trust tags and are not pending. They remain usable. If an
  ecosystem wants a clean baseline, it has to re-issue or ask holders to re-receive; enabling the list does not
  retroactively flag old credentials.
- **Formats without a DID issuer.** mdoc and X.509-signed credentials use the X.509 trust path and are not affected by
  the DID list. Do not show them as "not on the DID trust list".

### Privacy and honesty

- Do not send the holder's identifiers to the trust list; the agent checks the issuer DID, not the holder.
- Do not imply that "trusted" means the claims are true. It means the issuer is recognised by the ecosystem.
- Keep the trust state visible on the credential after acceptance, so a later review can see what the holder decided.

## Rollout and policy choices

| Environment | Suggested setting                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| Development | `TRUST_LIST_DIDS_ENABLED=true`, `TRUST_LIST_HOLDER_POLICY=prompt`, fallback allowed outside production |
| Staging     | Same as production, with a copy of the real list                                                       |
| Production  | `TRUST_LIST_DIDS_ENABLED=true`, `ALLOW_TRUST_LIST_FALLBACK` unset, holder policy chosen per ecosystem  |

Two policy choices belong to the ecosystem lead:

- **`prompt`** (default): holders see unlisted issuers and decide. Best for open ecosystems and for a phased rollout,
  because it avoids losing credentials during list mistakes.
- **`reject`**: unlisted issuers cannot deliver credentials at all. Best where the ecosystem wants the list to be the
  only door, and where holder clients cannot be trusted to ask.

Verifier strictness does not depend on this choice. Even with `prompt`, a verifier rejects a presentation from an
issuer that is not on its own list.

## Frequently asked questions

**Does listing an issuer approve its credentials?**
No. It says the issuer is recognised by the ecosystem. Signature, status and claim checks still apply.

**Does removing an issuer delete credentials from wallets?**
No. It stops new receipts from being treated as trusted and makes verifiers reject presentations. Use revocation to
invalidate credentials.

**Can a holder accept a credential the ecosystem removed?**
Yes, acceptance is a holder-side record. It does not make verifiers accept the credential.

**What happens if the trust list is down?**
New receipts are stored as `unknown` and the holder decides. Verifiers reject, unless
`ALLOW_TRUST_LIST_FALLBACK=true` outside production. Do not use the fallback in production.

**Do we need one list per ecosystem?**
Usually yes. The list is the ecosystem's decision. A shared list operator can host several lists, but each ecosystem
should be able to point at its own artefact or trust-service scope.

**How do we audit a decision?**
Keep the published list and the decision records in version control, with effective dates and the approver. The agent
reads the current list per check, so the published artefact is the source of truth.
