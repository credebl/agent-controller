import type { AgentContext } from '@credo-ts/core'
import type { OpenId4VcIssuanceSessionRecord } from '@credo-ts/openid4vc'

import { OpenId4VcIssuanceSessionState, OpenId4VcIssuerService } from '@credo-ts/openid4vc'
import { Oauth2ErrorCodes, Oauth2ServerErrorResponseError } from '@openid4vc/oauth2'

import { isRevokedInStatusList } from './statusListService'

interface StoredStatusListEntry {
  credentialSupportedId?: string
  listId: string
  index: number
  mechanism?: string
}

/** Sessions whose current credential request was refused, but whose other credentials can still be requested. */
const sessionsToKeepOpen = new WeakSet<OpenId4VcIssuanceSessionRecord>()

async function isRevoked(issuanceSession: OpenId4VcIssuanceSessionRecord, configurationId: string): Promise<boolean> {
  const stored = issuanceSession.issuanceMetadata?.StatusListInfo
  const entries = (Array.isArray(stored) ? (stored as StoredStatusListEntry[]) : []).filter(
    (entry) => entry.credentialSupportedId === configurationId,
  )
  const revoked = await Promise.all(
    entries.map(({ listId, index, mechanism }) =>
      isRevokedInStatusList(listId, index, mechanism === 'bitstring' ? 'bitstring' : 'token'),
    ),
  )
  return revoked.includes(true)
}

/** Whether the wallet has, or can still get, a credential of this offer. An unreadable status counts as "can". */
async function hasUsableCredential(issuanceSession: OpenId4VcIssuanceSessionRecord): Promise<boolean> {
  if (issuanceSession.issuedCredentials.length > 0) return true
  const revoked = await Promise.all(
    issuanceSession.credentialOfferPayload.credential_configuration_ids.map((id) =>
      isRevoked(issuanceSession, id).catch(() => false),
    ),
  )
  return revoked.includes(false)
}

/**
 * Refuses to issue a credential that was revoked after it was offered. The status list is read, rather than a flag on
 * the session, because Credo writes back the whole session record with every request and could undo such a flag.
 *
 * @throws `credential_request_denied` when the credential is revoked, `server_error` when its status can't be read
 */
export async function assertCredentialNotRevoked(
  agentContext: AgentContext,
  issuanceSession: OpenId4VcIssuanceSessionRecord,
  credentialConfigurationId: string,
): Promise<void> {
  let revoked: boolean
  try {
    revoked = await isRevoked(issuanceSession, credentialConfigurationId)
  } catch (error) {
    agentContext.config.logger.error(
      `Status of credential '${credentialConfigurationId}' in issuance session ${issuanceSession.id} could not be read`,
      { error },
    )
    sessionsToKeepOpen.add(issuanceSession)
    throw new Oauth2ServerErrorResponseError(
      {
        error: Oauth2ErrorCodes.ServerError,
        error_description: 'The revocation status of the credential could not be checked',
      },
      { status: 500, cause: error },
    )
  }
  if (!revoked) return

  if (await hasUsableCredential(issuanceSession)) sessionsToKeepOpen.add(issuanceSession)
  throw new Oauth2ServerErrorResponseError({
    error: Oauth2ErrorCodes.CredentialRequestDenied,
    error_description: `Credential '${credentialConfigurationId}' has been revoked`,
  })
}

type UpdateState = (
  agentContext: AgentContext,
  issuanceSession: OpenId4VcIssuanceSessionRecord,
  newState: OpenId4VcIssuanceSessionState,
) => Promise<void>

let installed = false

/**
 * Credo's credential endpoint moves the session to `Error` after any failed credential request, and then refuses every
 * other credential of the offer. After a refusal by `assertCredentialNotRevoked` the session stays open instead, when
 * the offer has other credentials that are not revoked.
 */
export function installRevokedCredentialSessionState(): void {
  if (installed) return
  installed = true

  const prototype = OpenId4VcIssuerService.prototype as unknown as { updateState: UpdateState }
  const original = prototype.updateState

  prototype.updateState = async function (this: unknown, agentContext, issuanceSession, newState) {
    const keepOpen = sessionsToKeepOpen.delete(issuanceSession)
    if (!keepOpen || newState !== OpenId4VcIssuanceSessionState.Error) {
      return original.call(this, agentContext, issuanceSession, newState)
    }
    issuanceSession.errorMessage = undefined
    return original.call(
      this,
      agentContext,
      issuanceSession,
      issuanceSession.issuedCredentials.length > 0
        ? OpenId4VcIssuanceSessionState.CredentialsPartiallyIssued
        : OpenId4VcIssuanceSessionState.CredentialRequestReceived,
    )
  }
}
