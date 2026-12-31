import type { Agent, JsonObject, JwsProtectedHeaderOptions, VerificationMethod } from '@credo-ts/core'

import { JwsService, JwtPayload, parseDid } from '@credo-ts/core'
import { StatusList, getListFromStatusListJWT } from '@sd-jwt/jwt-status-list'

import { BadRequestError, ForbiddenError } from '../errors/errors'
import { CREDENTIALS_V2_CONTEXT_URL } from '../vc-jsonld/constants'
import { signV2Credential } from '../vc-jsonld/signV2Credential'

import { MIN_BITSTRING_LENGTH, createEmptyBitstring, decodeBitstring, encodeBitstring, setBit } from './bitstring'
import { STATUS_LISTS_PATH } from './constant'
import { getAlgFromVerificationMethod, getVerificationMethod, fetchWithTimeout } from './helpers'

const statusListLocks = new Map<string, Promise<void>>()

export function getServerUrl() {
  const url = process.env.STATUS_LIST_SERVER_URL
  if (!url) {
    throw new Error('STATUS_LIST_SERVER_URL is not configured')
  }
  return url.endsWith('/') ? url.slice(0, -1) : url
}

function getApiKeyHeaders() {
  const key = process.env.STATUS_LIST_API_KEY
  if (!key) {
    throw new Error('STATUS_LIST_API_KEY is not configured')
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  headers['x-api-key'] = key
  return headers
}

const STATUS_LIST_PATCH_MAX_ATTEMPTS = 5
const BITSTRING_STATUS_LIST_CREDENTIAL_TYPE = 'BitstringStatusListCredential'
const BITSTRING_STATUS_LIST_TYPE = 'BitstringStatusList'

function patchAttemptsExhausted(lastError: Error | undefined, label: string): Error {
  return new Error(
    `Failed to update ${label} on server after ${STATUS_LIST_PATCH_MAX_ATTEMPTS} attempts: ${
      lastError?.message ?? 'concurrent updates'
    }`,
  )
}

function getIfMatchHeaders(etag: string | null): Record<string, string> {
  return etag ? { 'If-Match': etag } : {}
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function getKmsKeyIdForDid(agent: Agent, did: string, verificationMethodId: string) {
  const didRecords = await agent.dids.getCreatedDids({ did })
  const didRecord = didRecords[0]
  if (didRecord && didRecord.keys) {
    const relativeId = verificationMethodId.includes('#') ? verificationMethodId.split('#')[1] : verificationMethodId
    const keyMap = didRecord.keys.find(
      (k: any) => k.didDocumentRelativeKeyId === `#${relativeId}` || k.didDocumentRelativeKeyId === relativeId,
    )
    if (keyMap) {
      return keyMap.kmsKeyId
    }
  }
  return verificationMethodId
}

async function signStatusList(
  agent: Agent,
  verificationMethod: VerificationMethod,
  statusList: StatusList,
  listId: string,
  issuerDid: string,
): Promise<string> {
  const payload = new JwtPayload({
    iss: issuerDid,
    sub: `${getServerUrl()}/${STATUS_LISTS_PATH}/${listId}`,
    iat: Math.floor(Date.now() / 1000),
    additionalClaims: {
      status_list: {
        bits: statusList.getBitsPerStatus(),
        lst: statusList.compressStatusList(),
      },
    },
  })

  const alg = getAlgFromVerificationMethod(verificationMethod)
  const jwsService = agent.dependencyManager.resolve(JwsService)
  const kmsKeyId = await getKmsKeyIdForDid(agent, issuerDid, verificationMethod.id)

  const header: JwsProtectedHeaderOptions = {
    alg: alg as any,
    typ: 'statuslist+jwt',
    kid: verificationMethod.id,
  }

  return jwsService.createJwsCompact(agent.context, {
    keyId: kmsKeyId,
    payload,
    protectedHeaderOptions: header,
  })
}

export async function checkAndCreateStatusList(agent: Agent, listId: string, issuerDid: string, listSize?: number) {
  const previousLock = statusListLocks.get(listId) || Promise.resolve()

  let releaseLock: () => void
  const currentLock = new Promise<void>((resolve) => {
    releaseLock = resolve
  })

  statusListLocks.set(listId, currentLock)

  try {
    await previousLock

    const uri = `${getServerUrl()}/${STATUS_LISTS_PATH}/${listId}`

    const res = await fetchWithTimeout(uri, {
      headers: getApiKeyHeaders(),
    })

    if (res.status === 404) {
      const size = listSize || Number(process.env.STATUS_LIST_DEFAULT_SIZE)
      if (!size || !Number.isInteger(size) || size <= 0) {
        throw new Error(
          `[checkAndCreateStatusList] invalid status list size: ${size}. Set STATUS_LIST_DEFAULT_SIZE to a positive integer.`,
        )
      }
      const statusList = new StatusList(new Array(size).fill(0), 1)

      const didDocument = await agent.dids.resolve(issuerDid)
      const verificationMethod = didDocument.didDocument ? getVerificationMethod(didDocument.didDocument) : undefined

      if (!verificationMethod) {
        throw new Error(`Could not find suitable verification method (assertionMethod) for DID ${issuerDid}`)
      }

      const jwt = await signStatusList(agent, verificationMethod, statusList, listId, issuerDid)
      const postRes = await fetchWithTimeout(`${getServerUrl()}/${STATUS_LISTS_PATH}`, {
        method: 'POST',
        headers: getApiKeyHeaders(),
        body: JSON.stringify({ id: listId, jwt }),
      })

      if (!postRes.ok && postRes.status !== 409) {
        const errBody = await postRes.text()
        throw new Error(`Failed to create list on server: ${postRes.status} ${errBody}`)
      }
    } else if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new Error(`Failed to check status list ${listId} at ${uri}: ${res.status} ${res.statusText} ${errBody}`)
    }
  } catch (error) {
    throw error
  } finally {
    releaseLock!()
    if (statusListLocks.get(listId) === currentLock) {
      statusListLocks.delete(listId)
    }
  }
}

export function revokeCredentialInStatusList(agent: Agent, listId: string, index: number, issuerDid: string) {
  return withStatusListLock(listId, () => {
    const uri = `${getServerUrl()}/${STATUS_LISTS_PATH}/${listId}`
    let lastError: Error | undefined

    const attemptPatch = async (attempt: number): Promise<void> => {
      const res = await fetchWithTimeout(uri, { headers: getApiKeyHeaders() })
      if (!res.ok) {
        const errBody = await res.text().catch(() => '')
        throw new Error(`Failed to fetch status list to revoke at ${uri}: ${res.status} ${res.statusText} ${errBody}`)
      }

      const currentJwt = await res.text()
      const statusList = getListFromStatusListJWT(currentJwt)
      statusList.setStatus(index, 1)

      const verificationMethod = await resolveAssertionMethod(agent, issuerDid)
      const newJwt = await signStatusList(agent, verificationMethod, statusList, listId, issuerDid)

      const patchRes = await fetchWithTimeout(uri, {
        method: 'PATCH',
        headers: { ...getApiKeyHeaders(), ...getIfMatchHeaders(res.headers.get('etag')) },
        body: JSON.stringify({ jwt: newJwt }),
      })
      if (patchRes.ok) {
        return
      }

      const errBody = await patchRes.text()
      lastError = new Error(`Failed to update status list on server: ${patchRes.status} ${errBody}`)
      if (patchRes.status !== 412) {
        throw lastError
      }
      if (attempt + 1 >= STATUS_LIST_PATCH_MAX_ATTEMPTS) {
        throw patchAttemptsExhausted(lastError, 'status list')
      }

      await delay(50 * (attempt + 1))
      return attemptPatch(attempt + 1)
    }

    return attemptPatch(0)
  })
}

async function withStatusListLock<T>(listId: string, fn: () => Promise<T>): Promise<T> {
  const previousLock = statusListLocks.get(listId) || Promise.resolve()

  let releaseLock: () => void
  const currentLock = new Promise<void>((resolve) => {
    releaseLock = resolve
  })

  statusListLocks.set(listId, currentLock)

  try {
    await previousLock
    return await fn()
  } finally {
    releaseLock!()
    if (statusListLocks.get(listId) === currentLock) {
      statusListLocks.delete(listId)
    }
  }
}

async function resolveAssertionMethod(agent: Agent, issuerDid: string): Promise<VerificationMethod> {
  const didDocument = await agent.dids.resolve(issuerDid)
  const verificationMethod = didDocument.didDocument ? getVerificationMethod(didDocument.didDocument) : undefined
  if (!verificationMethod) {
    throw new Error(`Could not find suitable verification method (assertionMethod) for DID ${issuerDid}`)
  }
  return verificationMethod
}

/**
 * Reject bitstring list sizes that cannot be encoded as a valid bitstring.
 */
function assertBitstringListSize(listSize: number): void {
  if (!Number.isInteger(listSize) || listSize < MIN_BITSTRING_LENGTH || listSize % 8 !== 0) {
    throw new BadRequestError(
      `Bitstring status list size must be a multiple of 8 and at least ${MIN_BITSTRING_LENGTH} bits, received ${listSize}`,
    )
  }
}

function buildBitstringStatusListCredential(listId: string, issuerDid: string, bits: Uint8Array): JsonObject {
  const uri = `${getServerUrl()}/${STATUS_LISTS_PATH}/${listId}`

  return {
    '@context': [CREDENTIALS_V2_CONTEXT_URL],
    id: uri,
    type: ['VerifiableCredential', 'BitstringStatusListCredential'],
    issuer: issuerDid,
    validFrom: new Date().toISOString(),
    credentialSubject: {
      id: `${uri}#list`,
      type: 'BitstringStatusList',
      statusPurpose: 'revocation',
      encodedList: encodeBitstring(bits),
    },
  }
}

function didIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    return parseDid(value).did
  } catch {
    return value
  }
}

function assertStatusListIssuer(credential: JsonObject, listId: string, issuerDid: string): void {
  const issuerValue = credential.issuer
  const issuerId = typeof issuerValue === 'object' ? (issuerValue as { id?: unknown } | null)?.id : issuerValue
  const listIssuer = didIdentifier(issuerId)
  const expectedIssuer = didIdentifier(issuerDid)

  if (!listIssuer || !expectedIssuer || listIssuer !== expectedIssuer) {
    throw new ForbiddenError(`Status list ${listId} is not issued by ${issuerDid}`)
  }
}

function getStringTypes(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value]
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string')
  }
  return []
}

async function assertCompatibleBitstringStatusListResponse(
  res: Response,
  listId: string,
  issuerDid: string,
): Promise<JsonObject> {
  let credential: unknown
  try {
    credential = await res.json()
  } catch {
    throw new BadRequestError(`Status list ${listId} is not a bitstring status list credential`)
  }

  if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
    throw new BadRequestError(`Status list ${listId} is not a bitstring status list credential`)
  }

  const listCredential = credential as JsonObject
  const incompatibleList = new BadRequestError(
    `Status list ${listId} is not a revocation bitstring status list credential`,
  )

  if (!getStringTypes(listCredential.type).includes(BITSTRING_STATUS_LIST_CREDENTIAL_TYPE)) {
    throw incompatibleList
  }

  assertStatusListIssuer(listCredential, listId, issuerDid)

  const subjectValue = listCredential.credentialSubject
  const subject = (Array.isArray(subjectValue) ? subjectValue[0] : subjectValue) as Record<string, unknown> | undefined
  if (!subject || !getStringTypes(subject.type).includes(BITSTRING_STATUS_LIST_TYPE)) {
    throw incompatibleList
  }
  if (subject.statusPurpose !== 'revocation' || (subject.statusSize !== undefined && subject.statusSize !== 1)) {
    throw incompatibleList
  }
  if (typeof subject.encodedList !== 'string') {
    throw incompatibleList
  }

  try {
    decodeBitstring(subject.encodedList)
  } catch (error) {
    throw new BadRequestError(
      `Status list ${listId} contains an invalid encodedList: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  return listCredential
}

/** Whether the list was signed with the draft `credentials/v2` context, which other verifiers do not accept. */
function isDraftContextStatusList(credential: JsonObject): boolean {
  const subjectValue = credential.credentialSubject
  const subject = (Array.isArray(subjectValue) ? subjectValue[0] : subjectValue) as JsonObject | undefined
  // Lists from before the published context carry `statusSize`, which it does not define for a list.
  return subject?.statusSize !== undefined
}

/** Readies a fetched list for signing again, with the bit at `index` set when one is given. */
function prepareBitstringStatusListCredential(credential: JsonObject, listId: string, index?: number): void {
  const subjectValue = credential.credentialSubject
  const subject = (Array.isArray(subjectValue) ? subjectValue[0] : subjectValue) as Record<string, unknown> | undefined

  if (!subject || typeof subject.encodedList !== 'string') {
    throw new Error(`Status list ${listId} does not contain a bitstring encodedList`)
  }
  if (subject.statusSize !== undefined && subject.statusSize !== 1) {
    throw new Error(
      `Status list ${listId} uses statusSize ${String(subject.statusSize)}; only statusSize 1 is supported`,
    )
  }

  let bits: Uint8Array
  try {
    bits = decodeBitstring(subject.encodedList)
  } catch (error) {
    throw new BadRequestError(
      `Status list ${listId} contains an invalid encodedList: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  try {
    if (index !== undefined) setBit(bits, index, true)
  } catch (error) {
    throw new BadRequestError(
      `Cannot revoke bit ${index} in status list ${listId}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  subject.encodedList = encodeBitstring(bits)
  // 1 is the default, and the published context does not define the term for a list.
  delete subject.statusSize

  if ('proof' in credential) {
    delete credential.proof
  }
}

export function checkAndCreateBitstringStatusList(
  agent: Agent,
  listId: string,
  issuerDid: string,
  listSize = MIN_BITSTRING_LENGTH,
): Promise<void> {
  assertBitstringListSize(listSize)

  return withStatusListLock(listId, async () => {
    const uri = `${getServerUrl()}/${STATUS_LISTS_PATH}/${listId}`
    const res = await fetchWithTimeout(uri, { headers: getApiKeyHeaders() })

    if (res.status === 404) {
      const verificationMethod = await resolveAssertionMethod(agent, issuerDid)
      const bits = createEmptyBitstring(listSize)
      const credential = buildBitstringStatusListCredential(listId, issuerDid, bits)
      const vc = await signV2Credential(agent.context, {
        credential,
        verificationMethod: verificationMethod.id,
      })

      const postRes = await fetchWithTimeout(`${getServerUrl()}/${STATUS_LISTS_PATH}`, {
        method: 'POST',
        headers: getApiKeyHeaders(),
        body: JSON.stringify({ id: listId, vc }),
      })

      if (!postRes.ok && postRes.status !== 409) {
        const errBody = await postRes.text()
        throw new Error(`Failed to create bitstring status list on server: ${postRes.status} ${errBody}`)
      }

      if (postRes.status === 409) {
        const winnerRes = await fetchWithTimeout(uri, { headers: getApiKeyHeaders() })
        if (!winnerRes.ok) {
          const errBody = await winnerRes.text().catch(() => '')
          throw new Error(
            `Failed to check bitstring status list ${listId} at ${uri}: ${winnerRes.status} ${winnerRes.statusText} ${errBody}`,
          )
        }
        await assertCompatibleBitstringStatusListResponse(winnerRes, listId, issuerDid)
      }
      return
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new Error(
        `Failed to check bitstring status list ${listId} at ${uri}: ${res.status} ${res.statusText} ${errBody}`,
      )
    }

    const existing = await assertCompatibleBitstringStatusListResponse(res, listId, issuerDid)
    if (isDraftContextStatusList(existing)) {
      try {
        await patchBitstringStatusList(agent, listId, issuerDid)
      } catch (error) {
        // The list still works for this agent, so the offer goes ahead; the next use tries again.
        agent.config.logger.warn(`Status list ${listId} could not be signed again with the published W3C context`, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  })
}

export function revokeBitstringInStatusList(agent: Agent, listId: string, index: number, issuerDid: string) {
  return withStatusListLock(listId, () => patchBitstringStatusList(agent, listId, issuerDid, index))
}

/** Fetches, signs and stores the list, with the bit at `index` set when one is given. The caller holds the list's lock. */
function patchBitstringStatusList(agent: Agent, listId: string, issuerDid: string, index?: number): Promise<void> {
  const uri = `${getServerUrl()}/${STATUS_LISTS_PATH}/${listId}`
  let lastError: Error | undefined

  const attemptPatch = async (attempt: number): Promise<void> => {
    const res = await fetchWithTimeout(uri, { headers: getApiKeyHeaders() })
    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new Error(
        `Failed to fetch bitstring status list to update at ${uri}: ${res.status} ${res.statusText} ${errBody}`,
      )
    }

    const credential = (await res.json()) as JsonObject
    assertStatusListIssuer(credential, listId, issuerDid)
    prepareBitstringStatusListCredential(credential, listId, index)

    const verificationMethod = await resolveAssertionMethod(agent, issuerDid)
    const vc = await signV2Credential(agent.context, {
      credential,
      verificationMethod: verificationMethod.id,
    })

    const patchRes = await fetchWithTimeout(uri, {
      method: 'PATCH',
      headers: { ...getApiKeyHeaders(), ...getIfMatchHeaders(res.headers.get('etag')) },
      body: JSON.stringify({ vc }),
    })
    if (patchRes.ok) {
      return
    }

    const errBody = await patchRes.text()
    lastError = new Error(`Failed to update bitstring status list on server: ${patchRes.status} ${errBody}`)
    if (patchRes.status !== 412) {
      throw lastError
    }
    if (attempt + 1 >= STATUS_LIST_PATCH_MAX_ATTEMPTS) {
      throw patchAttemptsExhausted(lastError, 'bitstring status list')
    }

    await delay(50 * (attempt + 1))
    return attemptPatch(attempt + 1)
  }

  return attemptPatch(0)
}
