import { metrics as sdkMetrics } from '@opentelemetry/sdk-node'

import {
  applyMetricsEnv,
  MEMORY_METRIC_NAMES,
  normalizeOtlpEndpoint,
  registerMemoryMetrics,
} from '../src/memoryMetrics'

class TestMetricReader extends sdkMetrics.MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

describe('memoryMetrics', () => {
  test('emits process rss, heap, external, arrayBuffers, and heap limit gauges', async () => {
    const reader = new TestMetricReader()
    const provider = new sdkMetrics.MeterProvider({ readers: [reader] })
    const meter = provider.getMeter('test-memory-meter')

    const sample: NodeJS.MemoryUsage = {
      rss: 256 * 1024 * 1024,
      heapTotal: 128 * 1024 * 1024,
      heapUsed: 96 * 1024 * 1024,
      external: 24 * 1024 * 1024,
      arrayBuffers: 12 * 1024 * 1024,
    }
    const sampleHeapLimit = 4 * 1024 * 1024 * 1024

    const registration = registerMemoryMetrics({
      meter,
      readMemoryUsage: () => sample,
      readHeapLimit: () => sampleHeapLimit,
    })

    try {
      const { resourceMetrics, errors } = await reader.collect()
      expect(errors).toEqual([])

      const metrics = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics)
      const byName = new Map(metrics.map((metric) => [metric.descriptor.name, metric]))

      expect(byName.get(MEMORY_METRIC_NAMES.rss)?.descriptor.unit).toBe('By')
      expect(byName.get(MEMORY_METRIC_NAMES.rss)?.dataPoints[0]?.value).toBe(sample.rss)
      expect(byName.get(MEMORY_METRIC_NAMES.heapUsed)?.dataPoints[0]?.value).toBe(sample.heapUsed)
      expect(byName.get(MEMORY_METRIC_NAMES.heapTotal)?.dataPoints[0]?.value).toBe(sample.heapTotal)
      expect(byName.get(MEMORY_METRIC_NAMES.external)?.dataPoints[0]?.value).toBe(sample.external)
      expect(byName.get(MEMORY_METRIC_NAMES.arrayBuffers)?.dataPoints[0]?.value).toBe(sample.arrayBuffers)
      expect(byName.get(MEMORY_METRIC_NAMES.heapLimit)?.dataPoints[0]?.value).toBe(sampleHeapLimit)
    } finally {
      registration.unregister()
      await provider.shutdown()
    }
  })

  test('reflects updated memory readings on subsequent collections and stops after unregister', async () => {
    const reader = new TestMetricReader()
    const provider = new sdkMetrics.MeterProvider({ readers: [reader] })
    const meter = provider.getMeter('test-memory-updates')

    let currentRss = 100_000_000
    let readCount = 0
    const registration = registerMemoryMetrics({
      meter,
      readMemoryUsage: () => {
        readCount += 1
        return {
          rss: currentRss,
          heapTotal: 50_000_000,
          heapUsed: 40_000_000,
          external: 5_000_000,
          arrayBuffers: 1_000_000,
        }
      },
      readHeapLimit: () => 2_000_000_000,
    })

    const first = await reader.collect()
    const firstRss = first.resourceMetrics.scopeMetrics
      .flatMap((scope) => scope.metrics)
      .find((metric) => metric.descriptor.name === MEMORY_METRIC_NAMES.rss)?.dataPoints[0]?.value
    expect(firstRss).toBe(100_000_000)
    expect(readCount).toBe(1)

    currentRss = 220_000_000
    const second = await reader.collect()
    const secondRss = second.resourceMetrics.scopeMetrics
      .flatMap((scope) => scope.metrics)
      .find((metric) => metric.descriptor.name === MEMORY_METRIC_NAMES.rss)?.dataPoints[0]?.value
    expect(secondRss).toBe(220_000_000)
    expect(readCount).toBe(2)

    registration.unregister()
    currentRss = 330_000_000
    await reader.collect()
    expect(readCount).toBe(2)

    await provider.shutdown()
  })

  test('maps the metrics endpoint, API key and interval onto the standard OpenTelemetry variables', () => {
    const env: NodeJS.ProcessEnv = {
      OTEL_METRICS_EXPORTER: 'otlp,console',
      OTEL_METRICS_OTLP_ENDPOINT: ' https://otel.example/v1/metrics ',
      OTEL_METRICS_EXPORT_INTERVAL_MS: '15000',
      OTEL_METRIC_EXPORT_INTERVAL: '30000',
      OTEL_HEADERS_KEY: 'test,key=1',
    }
    applyMetricsEnv(env)

    expect(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBe('https://otel.example/v1/metrics')
    expect(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBe('Authorization=Api-Key%20test%2Ckey%3D1')
    expect(env.OTEL_METRIC_EXPORT_INTERVAL).toBe('15000')
    // The SDK handles the exporter list, including none, console and prometheus
    expect(env.OTEL_METRICS_EXPORTER).toBe('otlp,console')
  })

  test('leaves the standard variables alone when the application settings are blank', () => {
    const env: NodeJS.ProcessEnv = {
      OTEL_METRICS_OTLP_ENDPOINT: '   ',
      OTEL_METRICS_EXPORT_INTERVAL_MS: '',
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'https://standard.example/v1/metrics',
      OTEL_METRIC_EXPORT_INTERVAL: '30000',
    }
    const before = { ...env }
    applyMetricsEnv(env)

    expect(env).toEqual(before)
  })

  test('sends the API key only to a valid endpoint set for this application', () => {
    const endpoints = [
      {},
      { OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'https://standard.example/v1/metrics' },
      { OTEL_METRICS_OTLP_ENDPOINT: 'not a url' },
    ]
    for (const endpoint of endpoints) {
      const env: NodeJS.ProcessEnv = { ...endpoint, OTEL_HEADERS_KEY: 'test-key' }
      applyMetricsEnv(env)
      expect(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBeUndefined()
    }
  })

  test('keeps existing metrics headers and credentials', () => {
    const base = { OTEL_METRICS_OTLP_ENDPOINT: 'https://otel.example/v1/metrics', OTEL_HEADERS_KEY: 'test-key' }

    const extra: NodeJS.ProcessEnv = { ...base, OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'x-tenant=a' }
    applyMetricsEnv(extra)
    expect(extra.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBe('x-tenant=a,Authorization=Api-Key%20test-key')

    const specific: NodeJS.ProcessEnv = { ...base, OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'x-tenant=a, authorization=own' }
    applyMetricsEnv(specific)
    expect(specific.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBe('x-tenant=a, authorization=own')

    const generic: NodeJS.ProcessEnv = { ...base, OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=own' }
    applyMetricsEnv(generic)
    expect(generic.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBeUndefined()
  })

  test('treats blank OTLP endpoints as unset', () => {
    expect(normalizeOtlpEndpoint(undefined)).toBeUndefined()
    expect(normalizeOtlpEndpoint('')).toBeUndefined()
    expect(normalizeOtlpEndpoint('   ')).toBeUndefined()
    expect(normalizeOtlpEndpoint(' https://otel.example/v1/metrics ')).toBe('https://otel.example/v1/metrics')
  })
})
