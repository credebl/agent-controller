---
'agent-controller': patch
---

Fix W3C JSON-LD (`ldp_vc`) credential signing failing with "Dereferencing a URL did not result in a valid JSON-LD object" when a remote context must be fetched. The `undici` resolution (6.x) was incompatible with the undici bundled in Node 26's built-in `fetch`; it is now aligned to 8.x.
