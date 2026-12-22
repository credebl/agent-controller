import { metrics as sdkMetrics } from '@opentelemetry/sdk-node'

import {
  buildMetricHeaders,
  buildOtlpMetricReaders,
  DEFAULT_METRICS_EXPORT_INTERVAL_MS,
  MEMORY_METRIC_NAMES,
  normalizeOtlpEndpoint,
  parseMetricsExportIntervalMs,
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

  test('returns no metric readers when OTEL_ENABLED is not true', () => {
    expect(buildOtlpMetricReaders({})).toEqual([])
    expect(buildOtlpMetricReaders({ OTEL_ENABLED: 'false' })).toEqual([])
  })

  test('builds a PeriodicExportingMetricReader when OTEL_ENABLED is true', async () => {
    const readers = buildOtlpMetricReaders({
      OTEL_ENABLED: 'true',
      OTEL_METRICS_OTLP_ENDPOINT: 'http://127.0.0.1:4318/v1/metrics',
      OTEL_METRICS_EXPORT_INTERVAL_MS: '15000',
      OTEL_HEADERS_KEY: 'secret-token',
    })

    expect(readers).toHaveLength(1)
    expect(readers[0]).toBeInstanceOf(sdkMetrics.PeriodicExportingMetricReader)

    await Promise.all(readers.map((reader) => reader.shutdown()))
  })

  test('parses export interval and API key headers safely', () => {
    expect(parseMetricsExportIntervalMs(undefined)).toBe(DEFAULT_METRICS_EXPORT_INTERVAL_MS)
    expect(parseMetricsExportIntervalMs('')).toBe(DEFAULT_METRICS_EXPORT_INTERVAL_MS)
    expect(parseMetricsExportIntervalMs('0')).toBe(DEFAULT_METRICS_EXPORT_INTERVAL_MS)
    expect(parseMetricsExportIntervalMs('-500')).toBe(DEFAULT_METRICS_EXPORT_INTERVAL_MS)
    expect(parseMetricsExportIntervalMs('abc')).toBe(DEFAULT_METRICS_EXPORT_INTERVAL_MS)
    expect(parseMetricsExportIntervalMs('30000')).toBe(30_000)

    expect(buildMetricHeaders(undefined)).toBeUndefined()
    expect(buildMetricHeaders('')).toBeUndefined()
    expect(buildMetricHeaders('   ')).toBeUndefined()
    expect(buildMetricHeaders('abc123')).toEqual({ Authorization: 'Api-Key abc123' })

    expect(normalizeOtlpEndpoint(undefined)).toBeUndefined()
    expect(normalizeOtlpEndpoint('')).toBeUndefined()
    expect(normalizeOtlpEndpoint('   ')).toBeUndefined()
    expect(normalizeOtlpEndpoint(' https://otel.example/v1/metrics ')).toBe('https://otel.example/v1/metrics')
  })

  test('ignores blank OTLP endpoint strings without throwing', async () => {
    const readers = buildOtlpMetricReaders({
      OTEL_ENABLED: 'true',
      OTEL_METRICS_OTLP_ENDPOINT: '   ',
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: '',
    })

    expect(readers).toHaveLength(1)
    await Promise.all(readers.map((reader) => reader.shutdown()))
  })
})
