---
'agent-controller': patch
---

Use Bun (1.4.5) as the package manager and for CI, replacing Yarn, with `bun.lock` as the only lockfile. The Docker image is built with Bun but still runs on Node.js, and is about 59% smaller (2.02 GB to 820 MB) because it now ships production dependencies only. Controllers import from `@tsoa/runtime` instead of `tsoa`; the generated API routes and Swagger spec are unchanged.
