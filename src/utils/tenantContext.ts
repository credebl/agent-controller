const TENANT_CONTEXT_PREFIX = 'tenant-'

/**
 * The tenant id of a Credo agent context. Credo's context correlation id for a tenant is `tenant-<tenant id>`; the
 * platform and the trust service know the tenant by its id alone. Returns `undefined` for the root agent context.
 */
export function tenantIdFromContextCorrelationId(contextCorrelationId: string | undefined): string | undefined {
  if (!contextCorrelationId?.startsWith(TENANT_CONTEXT_PREFIX)) return undefined
  return contextCorrelationId.slice(TENANT_CONTEXT_PREFIX.length) || undefined
}
