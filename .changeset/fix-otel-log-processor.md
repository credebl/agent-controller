---
'agent-controller': patch
---

Fix startup with `OTEL_ENABLED=true`: the log processor was set up with the OpenTelemetry sdk-logs API from before 0.200 (`addLogRecordProcessor`, and an exporter passed directly to `BatchLogRecordProcessor`), so the agent crashed on start. The processor is now passed to the `LoggerProvider` constructor as `{ exporter }`.
