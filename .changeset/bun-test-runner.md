---
'agent-controller': patch
---

Replace Jest with `bun test` as the unit and live-integration test runner. The 44 unit suites (659 tests) run on Bun with the same pass count; a small import-hygiene pass marks type-only imports (`express` `Request`, `@tsoa/runtime` `TsoaResponse`, controller DTO/types and example types) so Bun's CJS interop does not treat them as missing runtime exports, while runtime enums/constants stay value imports. The default `bun run test` now runs `bun test --parallel` on everything outside `e2e/` and accepts a file filter (`bun run test <path>`); integration scripts use `bun test` with Bun's timeout and concurrency flags. Jest, `ts-jest` and `@types/jest` are removed in favour of `bun-types`, and the obsolete Jest config files are deleted.
