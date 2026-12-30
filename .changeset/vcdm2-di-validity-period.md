---
'agent-controller': patch
---

The agent now checks `validFrom` and `validUntil` of VCDM 2.0 JSON-LD credentials with an `eddsa-jcs-2022` proof, as it already did for the other proofs and formats. Before, an expired or not yet valid one was accepted. It is now rejected when it is verified, presented or received by a wallet, and a Bitstring status list outside its validity period is rejected too. A difference of up to the agent's allowed clock skew is accepted.
