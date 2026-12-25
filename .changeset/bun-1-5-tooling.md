---
'agent-controller': patch
---

Upgrade the build toolchain to Bun 1.5.0 in `package.json`, CI, the Dockerfile and `packageManager`, and use Bun's built-in `bun check`, `bun lint` and `bun fmt` for type checking, linting and formatting. The checks now run with TypeScript 7 semantics, so the Polygon `DidCreateOptions` type is imported from the package root and `resolveSigningKey` has an explicit return type. Also bump Node.js to the latest LTS patch, 26.15.1, in CI, the Dockerfile and the README. Ahead-of-time compilation (`bun compile`) is deliberately not adopted: the app's native dependencies and dynamic requires are not compatible with it.
