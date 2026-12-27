import type { BatchObservableResult, Meter, ObservableGauge } from '@opentelemetry/api'

import { metrics } from '@opentelemetry/api'
import * as v8 from 'node:v8'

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

export function normalizeOtlpEndpoint(rawValue: string | undefined): string | undefined {
  return rawValue?.trim() || undefined
}

/**
 * Maps this application's metrics settings onto the standard OpenTelemetry variables. The SDK then builds the metric
 * readers itself, so exporter lists such as `otlp,console` and the OTLP protocol settings keep working.
 * Must run before `NodeSDK` is constructed.
 */
export function applyMetricsEnv(env: NodeJS.ProcessEnv = process.env): void {
  const interval = env.OTEL_METRICS_EXPORT_INTERVAL_MS?.trim()
  if (interval) {
    env.OTEL_METRIC_EXPORT_INTERVAL = interval
  }

  const endpoint = normalizeOtlpEndpoint(env.OTEL_METRICS_OTLP_ENDPOINT)
  if (!endpoint) {
    return
  }
  env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = endpoint

  // The key is only sent to an endpoint set for this application. The SDK replaces an invalid URL with its default
  // endpoint, which must not receive the key. Existing metrics credentials are kept.
  const apiKey = env.OTEL_HEADERS_KEY?.trim()
  const metricHeaders = env.OTEL_EXPORTER_OTLP_METRICS_HEADERS?.trim()
  const hasAuthorization = [metricHeaders, env.OTEL_EXPORTER_OTLP_HEADERS].some((headers) =>
    /(^|,)\s*authorization\s*=/i.test(headers ?? ''),
  )
  if (apiKey && !hasAuthorization && URL.canParse(endpoint)) {
    const headerValue = encodeURIComponent(`Api-Key ${apiKey}`)
    const authorization = `Authorization=${headerValue}`
    env.OTEL_EXPORTER_OTLP_METRICS_HEADERS = metricHeaders ? `${metricHeaders},${authorization}` : authorization
  }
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
