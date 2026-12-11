import type { AgentContext, X509Certificate } from '@credo-ts/core'

import { X509ModuleConfig } from '@credo-ts/core'

import { AuthTypes, getAuthType } from './auth'
import { getX509CertsByClientToken, getX509CertsByUrl } from './oid4vc-agent'
import { tenantIdFromContextCorrelationId } from './tenantContext'

/**
 * The X509Module `getTrustedCertificatesForVerification` hook: the trusted roots for a certificate chain, from the trust
 * service (ClientAuth) or the trust list at `TRUST_LIST_URL` (NoAuth).
 */
export async function getTrustedCertificatesForVerification(
  agentContext: AgentContext,
  { certificateChain }: { certificateChain: X509Certificate[] },
): Promise<string[]> {
  if (getAuthType() === AuthTypes.ClientAuth) {
    // The trust service scopes trust per tenant and expects the tenant id, not Credo's `tenant-<id>` context id.
    const tenantId = tenantIdFromContextCorrelationId(agentContext.contextCorrelationId)
    return await getX509CertsByClientToken(tenantId, certificateChain)
  }

  // NoAuth: return all certs from the static trust list URL.
  // Locally the trust list service is often unreachable (placeholder URL),
  // so fall back to the certificates explicitly marked as trusted on this
  // agent (e.g. added through POST /x509/trusted).
  try {
    return await getX509CertsByUrl()
  } catch (error) {
    const nodeEnv = process.env.NODE_ENV?.toUpperCase()
    const isProd = nodeEnv === 'PROD' || nodeEnv === 'PRODUCTION'
    const allowFallback = process.env.ALLOW_TRUST_LIST_FALLBACK === 'true'

    if (isProd && !allowFallback) {
      agentContext.config.logger?.warn(
        '[getTrustedCertificatesForVerification] Trust list lookup failed in production environment. Falling back to agent trusted certificates is disabled. Set ALLOW_TRUST_LIST_FALLBACK=true to override.',
      )
      throw error
    }

    const agentTrustedCertificates = agentContext.dependencyManager.resolve(X509ModuleConfig).trustedCertificates
    if (agentTrustedCertificates && agentTrustedCertificates.length > 0) {
      agentContext.config.logger?.warn(
        `[getTrustedCertificatesForVerification] Trust list lookup failed, falling back to agent trusted certificates${isProd ? ' (explicitly allowed via ALLOW_TRUST_LIST_FALLBACK)' : ' (non-production environment)'}`,
      )
      return agentTrustedCertificates
    }
    throw error
  }
}
