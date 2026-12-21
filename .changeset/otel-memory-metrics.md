---
'agent-controller': minor
---

Report Node.js process memory metrics (`process.memory.usage`, `process.runtime.nodejs.memory.heap.used`, `process.runtime.nodejs.memory.heap.total`, `process.runtime.nodejs.memory.external`, `process.runtime.nodejs.memory.array_buffers`, and `v8js.memory.heap.limit`) over OpenTelemetry OTLP/HTTP when `OTEL_ENABLED=true`, configurable via `OTEL_METRICS_OTLP_ENDPOINT` and `OTEL_METRICS_EXPORT_INTERVAL_MS`, and document signal-based heap snapshot capture in `docs/observability-memory.md`.
