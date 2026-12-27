import type { BatchObservableResult, Meter, ObservableGauge } from '@opentelemetry/api'

import { metrics } from '@opentelemetry/api'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { metrics as sdkMetrics } from '@opentelemetry/sdk-node'
import * as v8 from 'v8'

export const DEFAULT_METRICS_EXPORT_INTERVAL_MS = 60_000
export const MEMORY_METER_NAME = 'credo-controller-runtime'

export const MEMORY_METRIC_NAMES = {
  rss: 'process.memory.usage',
  heapUsed: 'process.runtime.nodejs.memory.heap.used',
  heapTotal: 'process.runtime.nodejs.memory.heap.total',
  external: 'process.runtime.nodejs.memory.external',
  arrayBuffers: 'process.runtime.nodejs.memory.array_buffers',
  heapLimit: 'v8js.memory.heap.limit',
} as const

export interface MemoryMetricsOptions {
  meter?: Meter
  readMemoryUsage?: () => NodeJS.MemoryUsage
  readHeapLimit?: () => number
}

export interface MemoryMetricsRegistration {
  unregister: () => void
}

let activeDefaultRegistration: MemoryMetricsRegistration | undefined

export function parseMetricsExportIntervalMs(rawValue: string | undefined): number {
  if (!rawValue) {
    return DEFAULT_METRICS_EXPORT_INTERVAL_MS
  }
  const parsed = Number.parseInt(rawValue, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_METRICS_EXPORT_INTERVAL_MS
  }
  return parsed
}

export function normalizeOtlpEndpoint(rawValue: string | undefined): string | undefined {
  const trimmed = rawValue?.trim()
  return trimmed ? trimmed : undefined
}

export function buildMetricHeaders(apiKey: string | undefined): Record<string, string> | undefined {
  const trimmed = apiKey?.trim()
  if (!trimmed) {
    return undefined
  }
  return {
    Authorization: `Api-Key ${trimmed}`,
  }
}

export function buildOtlpMetricReaders(
  env: NodeJS.ProcessEnv = process.env,
): sdkMetrics.PeriodicExportingMetricReader[] | undefined {
  if (env.OTEL_ENABLED !== 'true') {
    return []
  }
  // Let the SDK handle an explicitly chosen exporter, such as none, console or prometheus
  if (env.OTEL_METRICS_EXPORTER && env.OTEL_METRICS_EXPORTER !== 'otlp') {
    return undefined
  }

  const url =
    normalizeOtlpEndpoint(env.OTEL_METRICS_OTLP_ENDPOINT) ??
    normalizeOtlpEndpoint(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT)
  const headers = buildMetricHeaders(env.OTEL_HEADERS_KEY)
  const exportIntervalMillis = parseMetricsExportIntervalMs(
    env.OTEL_METRICS_EXPORT_INTERVAL_MS ?? env.OTEL_METRIC_EXPORT_INTERVAL,
  )

  const exporter = new OTLPMetricExporter({
    ...(url ? { url } : {}),
    ...(headers ? { headers } : {}),
  })

  return [
    new sdkMetrics.PeriodicExportingMetricReader({
      exporter,
      exportIntervalMillis,
    }),
  ]
}

export function registerMemoryMetrics(options: MemoryMetricsOptions = {}): MemoryMetricsRegistration {
  const usingDefaultMeter = !options.meter
  if (usingDefaultMeter && activeDefaultRegistration) {
    return activeDefaultRegistration
  }

  const meter = options.meter ?? metrics.getMeter(MEMORY_METER_NAME)
  const readMemoryUsage = options.readMemoryUsage ?? (() => process.memoryUsage())
  const readHeapLimit = options.readHeapLimit ?? (() => v8.getHeapStatistics().heap_size_limit)

  const rssGauge = meter.createObservableGauge(MEMORY_METRIC_NAMES.rss, {
    description: 'Resident set size (total physical memory allocated to the process)',
    unit: 'By',
  })
  const heapUsedGauge = meter.createObservableGauge(MEMORY_METRIC_NAMES.heapUsed, {
    description: 'V8 JavaScript heap memory currently in use',
    unit: 'By',
  })
  const heapTotalGauge = meter.createObservableGauge(MEMORY_METRIC_NAMES.heapTotal, {
    description: 'Total V8 JavaScript heap memory allocated',
    unit: 'By',
  })
  const externalGauge = meter.createObservableGauge(MEMORY_METRIC_NAMES.external, {
    description: 'Memory used by C++ objects bound to JavaScript objects managed by V8',
    unit: 'By',
  })
  const arrayBuffersGauge = meter.createObservableGauge(MEMORY_METRIC_NAMES.arrayBuffers, {
    description: 'Memory allocated for ArrayBuffers, SharedArrayBuffers, and Node.js Buffers',
    unit: 'By',
  })
  const heapLimitGauge = meter.createObservableGauge(MEMORY_METRIC_NAMES.heapLimit, {
    description: 'Configured maximum V8 JavaScript heap size limit',
    unit: 'By',
  })

  const observables: ObservableGauge[] = [
    rssGauge,
    heapUsedGauge,
    heapTotalGauge,
    externalGauge,
    arrayBuffersGauge,
    heapLimitGauge,
  ]

  const callback = (result: BatchObservableResult): void => {
    const usage = readMemoryUsage()
    result.observe(rssGauge, usage.rss)
    result.observe(heapUsedGauge, usage.heapUsed)
    result.observe(heapTotalGauge, usage.heapTotal)
    result.observe(externalGauge, usage.external)
    result.observe(arrayBuffersGauge, usage.arrayBuffers)
    result.observe(heapLimitGauge, readHeapLimit())
  }

  meter.addBatchObservableCallback(callback, observables)

  const registration: MemoryMetricsRegistration = {
    unregister: () => {
      meter.removeBatchObservableCallback(callback, observables)
      if (usingDefaultMeter && activeDefaultRegistration === registration) {
        activeDefaultRegistration = undefined
      }
    },
  }

  if (usingDefaultMeter) {
    activeDefaultRegistration = registration
  }

  return registration
}
