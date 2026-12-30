# Memory Observability and Heap Diagnostics

When `OTEL_ENABLED=true`, `agent-controller` exports process memory metrics over OTLP/HTTP alongside traces and logs.
This makes it possible to track total process memory, V8 JavaScript heap usage, and off-heap memory across long-running
issuance or verification workloads, and to separate JavaScript retention from native addon allocations.

## Emitted OpenTelemetry Metrics

All memory instruments are collected together in a single batch observation per export interval under the
`credo-controller-runtime` meter, using bytes (`By`) as the unit:

| Metric name                                   | Source                                   | What it measures                                                               |
| --------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------ |
| `process.memory.usage`                        | `process.memoryUsage().rss`              | Resident set size — total physical memory allocated to the Node.js process     |
| `process.runtime.nodejs.memory.heap.used`     | `process.memoryUsage().heapUsed`         | V8 JavaScript heap currently in use                                            |
| `process.runtime.nodejs.memory.heap.total`    | `process.memoryUsage().heapTotal`        | Total V8 JavaScript heap allocated                                             |
| `process.runtime.nodejs.memory.external`      | `process.memoryUsage().external`         | C++ objects bound to JavaScript objects managed by V8                          |
| `process.runtime.nodejs.memory.array_buffers` | `process.memoryUsage().arrayBuffers`     | Memory allocated for `ArrayBuffer`, `SharedArrayBuffer`, and Node.js `Buffer`s |
| `v8js.memory.heap.limit`                      | `v8.getHeapStatistics().heap_size_limit` | Configured maximum V8 JavaScript heap size limit                               |

### Interpreting growth patterns

- **`heap.used` grows monotonically without returning to baseline after load stops:** JavaScript objects, closures,
  listeners, or in-memory caches are being retained in V8. Capture and compare V8 heap snapshots (below).
- **`external` or `array_buffers` grows with `rss` while `heap.used` stays flat:** Retained `Buffer` / `Uint8Array`
  payloads or native wrappers bound to JS objects.
- **`rss` grows while `heap.total` and `external` stay flat (`rss - heap.total - external` widens):** Unmanaged native
  allocations (for example in Askar, Indy VDR, AnonCreds, or OpenSSL) or glibc allocator fragmentation. Pair the metric
  trend with native allocator diagnostics (`MALLOC_ARENA_MAX=2` or `jemalloc` profiling) in a staging environment.

## Configuration

Metrics export is disabled unless `OTEL_ENABLED=true`. When disabled, no metric readers are created and no
background OTLP requests are sent.

```sh
OTEL_ENABLED=true
OTEL_SERVICE_NAME=agent-controller
OTEL_SERVICE_VERSION=2.3.4
OTEL_TRACES_OTLP_ENDPOINT=https://otel-collector.internal/v1/traces
OTEL_LOGS_OTLP_ENDPOINT=https://otel-collector.internal/v1/logs
OTEL_METRICS_OTLP_ENDPOINT=https://otel-collector.internal/v1/metrics
OTEL_METRICS_EXPORT_INTERVAL_MS=60000
OTEL_HEADERS_KEY=<api-key>
```

- `OTEL_METRICS_OTLP_ENDPOINT` sets the OTLP/HTTP metrics endpoint. If unset, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` is
  checked before falling back to the OpenTelemetry SDK default.
- `OTEL_METRICS_EXPORT_INTERVAL_MS` controls how often metrics are exported over OTLP (default `60000` ms). If unset,
  `OTEL_METRIC_EXPORT_INTERVAL` is checked. Neither applies to the `console` exporter, which always prints every 60
  seconds.
- `OTEL_HEADERS_KEY`, when set, sends `Authorization: Api-Key <value>` on metrics requests, but only to
  `OTEL_METRICS_OTLP_ENDPOINT`. For any other endpoint, set `OTEL_EXPORTER_OTLP_METRICS_HEADERS`. An `Authorization`
  header set there or in `OTEL_EXPORTER_OTLP_HEADERS` is kept instead of the key.
- `OTEL_METRICS_EXPORTER` selects the exporters: `otlp` (default), `console`, `prometheus`, a list such as
  `otlp,console`, or `none` to turn metrics off.
- `OTEL_EXPORTER_OTLP_METRICS_PROTOCOL` or `OTEL_EXPORTER_OTLP_PROTOCOL` selects `http/protobuf` (default), `http/json`
  or `grpc`.

## Capturing a Heap Snapshot on a Running Agent

Node.js provides a built-in, zero-code-change mechanism for capturing V8 heap snapshots on demand via `SIGUSR2`.

> **Security warning:** A V8 heap snapshot contains the full contents of JavaScript memory, including API keys, JWT
> secrets, wallet credentials, and active session payloads. Only capture snapshots in an isolated staging or
> reproduction environment, write them to an ephemeral directory owned by `appuser` (`chmod 700`), and delete the files
> immediately after analysis.

### 1. Start the agent with `--heapsnapshot-signal=SIGUSR2`

Set `NODE_OPTIONS` so Node writes snapshots to a dedicated writable directory (separate from `/app`) when signalled:

```sh
mkdir -p /tmp/heapdumps && chmod 700 /tmp/heapdumps
NODE_OPTIONS="--heapsnapshot-signal=SIGUSR2 --diagnostic-dir=/tmp/heapdumps" \
  node ./bin/afj-rest.js start ...
```

In Kubernetes or Docker, mount a temporary `emptyDir` volume at `/tmp/heapdumps` with sufficient free space (at least
2× the current heap size) and set `NODE_OPTIONS` in the pod or container environment.

A new Docker named volume belongs to `root`, so the agent cannot write snapshots to it. Give it to `appuser` before
starting the agent:

```sh
docker run --rm --user root -v heapdumps:/tmp/heapdumps --entrypoint sh <agent-image> \
  -c 'chown appuser:appuser /tmp/heapdumps && chmod 700 /tmp/heapdumps'
```

### 2. Trigger baseline and post-load snapshots

1. After warmup (before starting load), send `SIGUSR2` to PID 1 (or the Node process PID):

   ```sh
   kill -USR2 1
   ```

2. Run the workload (for example, a fixed batch of credential issuances), wait for active requests to drain, and send
   `SIGUSR2` again:

   ```sh
   kill -USR2 1
   ```

Node writes files named `Heap.<timestamp>.<pid>.<tid>.<seq>.heapsnapshot` into `/tmp/heapdumps`. Note that taking a
heap snapshot briefly pauses the event loop while V8 serialises the heap, so avoid triggering it on latency-sensitive
production pods.

### 3. Compare snapshots

1. Copy the two `.heapsnapshot` files to an isolated workstation and delete them from the container immediately.
2. Open Chrome DevTools -> **Memory** -> **Load** both snapshots.
3. Select the second snapshot, switch the view from **Summary** to **Comparison**, and compare against the baseline
   snapshot. Sort by **Size Delta** or **# Delta** to inspect constructors and retainer paths that grew and were not
   collected after the load stopped.
