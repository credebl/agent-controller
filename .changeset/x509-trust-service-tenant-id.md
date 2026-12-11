---
'agent-controller': patch
---

**X.509 trust check (ClientAuth) sends the tenant id.** A tenant of a multi-tenant agent asked the trust service with Credo's context id (`tenant-<id>`) as `tenantId`, which the trust service does not know (it expects the tenant's UUID), so certificate chains of tenants could not be matched. It now sends the tenant id itself. A dedicated agent is unchanged (no `tenantId`); a request at the root context of a multi-tenant agent now fails with "tenantId is required for shared agents" before calling the trust service, instead of sending `default`.
