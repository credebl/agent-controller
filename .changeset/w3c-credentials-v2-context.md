---
'agent-controller': minor
---

VCDM 2.0 JSON-LD credentials and Bitstring status lists are now signed with the `https://www.w3.org/ns/credentials/v2` context as the W3C publishes it. The bundled copy was an early draft, so other verifiers rejected every status list this agent signed.

- Status lists no longer carry `statusSize`. An existing list is signed again, with the same bits, the next time an offer or a revocation uses it.
- Credentials and status lists signed with the draft still verify in this agent.
- Signing a VCDM 2.0 credential with a claim that its `@context` does not define now answers 400 and names the claim. The published context has no catch-all vocabulary, so the signature would not cover such a claim. Add a context that defines it, or an inline `{ "@vocab": "https://example.com/vocab#" }`.
