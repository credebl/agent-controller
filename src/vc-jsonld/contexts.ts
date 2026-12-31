import { contexts as credentialsV2Contexts } from '@digitalcredentials/credentials-v2-context'

import { CREDENTIALS_V2_CONTEXT_URL, STATUS_V1_CONTEXT_URL } from './constants'

/**
 * `https://www.w3.org/ns/credentials/v2`, as published by the W3C. It has no `@vocab`: a term no context defines is
 * left out of the signed data, so signing and verification refuse such terms (see `findUndefinedTerms`).
 */
const CREDENTIALS_V2_CONTEXT = credentialsV2Contexts.get(CREDENTIALS_V2_CONTEXT_URL) as
  Record<string, unknown> | undefined

/**
 * `https://www.w3.org/ns/credentials/status/v1` — inline copy of the W3C Bitstring
 * Status List context (https://www.w3.org/ns/credentials/status/v1) so canonicalization
 * does not depend on a network fetch.
 */
const STATUS_V1_CONTEXT: Record<string, unknown> = {
  '@context': {
    '@protected': true,
    id: '@id',
    type: '@type',
    BitstringStatusListCredential: 'https://www.w3.org/ns/credentials/status#BitstringStatusListCredential',
    BitstringStatusList: {
      '@id': 'https://www.w3.org/ns/credentials/status#BitstringStatusList',
      '@context': {
        '@protected': true,
        id: '@id',
        type: '@type',
        encodedList: {
          '@id': 'https://www.w3.org/ns/credentials/status#encodedList',
          '@type': 'https://w3id.org/security#multibase',
        },
        statusPurpose: 'https://www.w3.org/ns/credentials/status#statusPurpose',
        ttl: 'https://www.w3.org/ns/credentials/status#ttl',
      },
    },
    BitstringStatusListEntry: {
      '@id': 'https://www.w3.org/ns/credentials/status#BitstringStatusListEntry',
      '@context': {
        '@protected': true,
        id: '@id',
        type: '@type',
        statusListCredential: {
          '@id': 'https://www.w3.org/ns/credentials/status#statusListCredential',
          '@type': '@id',
        },
        statusListIndex: 'https://www.w3.org/ns/credentials/status#statusListIndex',
        statusPurpose: 'https://www.w3.org/ns/credentials/status#statusPurpose',
        statusMessage: {
          '@id': 'https://www.w3.org/ns/credentials/status#statusMessage',
          '@context': {
            '@protected': true,
            id: '@id',
            type: '@type',
            message: 'https://www.w3.org/ns/credentials/status#message',
            status: 'https://www.w3.org/ns/credentials/status#status',
          },
        },
        statusReference: {
          '@id': 'https://www.w3.org/ns/credentials/status#statusReference',
          '@type': '@id',
        },
        statusSize: {
          '@id': 'https://www.w3.org/ns/credentials/status#statusSize',
          '@type': 'https://www.w3.org/2001/XMLSchema#integer',
        },
      },
    },
  },
}

const INLINE_CONTEXTS: Record<string, Record<string, unknown> | undefined> = {
  [CREDENTIALS_V2_CONTEXT_URL]: CREDENTIALS_V2_CONTEXT,
  [STATUS_V1_CONTEXT_URL]: STATUS_V1_CONTEXT,
}

/**
 * Returns an inline JSON-LD context document for known VCDM 2.0 / Bitstring
 * contexts, or `undefined` if the URL is not cached locally.
 */
export function getInlineContext(url: string): Record<string, unknown> | undefined {
  return INLINE_CONTEXTS[url]
}

const STATUS_NS = 'https://www.w3.org/ns/credentials/status#'

/**
 * The draft of `credentials/v2` (`0.0.1-beta.0`) this agent signed with before it moved to the published context.
 * Only for verifying what was signed then: other verifiers do not accept those signatures. It differs from the
 * published context in the catch-all `@vocab` and in where the status message, reference and size are defined.
 */
function buildDraftV2Context(): Record<string, unknown> | undefined {
  if (!CREDENTIALS_V2_CONTEXT) return undefined
  const draft = structuredClone(CREDENTIALS_V2_CONTEXT) as { '@context': Record<string, any> }
  const terms = draft['@context']
  const list = terms.BitstringStatusList['@context']
  const entry = terms.BitstringStatusListEntry['@context']

  terms['@vocab'] = 'https://www.w3.org/ns/credentials/issuer-dependent#'
  list.statusMessage = entry.statusMessage
  list.statusReference = entry.statusReference
  list.statusSize = {
    '@id': `${STATUS_NS}statusSize`,
    '@type': 'https://www.w3.org/2001/XMLSchema#positiveInteger',
  }
  delete entry.statusMessage
  delete entry.statusReference
  delete entry.statusSize
  return draft
}

let draftV2Context: Record<string, unknown> | undefined

/** {@link getInlineContext}, with the draft `credentials/v2` context instead of the published one. */
export function getDraftInlineContext(url: string): Record<string, unknown> | undefined {
  if (url !== CREDENTIALS_V2_CONTEXT_URL) return getInlineContext(url)
  draftV2Context ??= buildDraftV2Context()
  return draftV2Context
}
