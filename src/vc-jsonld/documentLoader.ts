import type { AgentContext, JsonObject } from '@credo-ts/core'

import { W3cCredentialsModuleConfig, vcLibraries } from '@credo-ts/core'

import { getDraftInlineContext, getInlineContext } from './contexts'

export type JsonLdDocumentLoader = (url: string) => Promise<any>

/**
 * Resolve the JSON-LD document loader configured for the agent context.
 */
export function resolveDocumentLoader(agentContext: AgentContext): JsonLdDocumentLoader {
  const config = agentContext.dependencyManager.resolve(W3cCredentialsModuleConfig)
  return config.documentLoader(agentContext) as unknown as JsonLdDocumentLoader
}

/**
 * Serve bundled VCDM 2.0 / Bitstring Status List contexts locally, even when the
 * configured loader would otherwise fetch them from the network. All other URLs
 * are delegated to the original loader.
 */
export function withInlineContexts(
  documentLoader: JsonLdDocumentLoader,
  inlineContextFor: (url: string) => Record<string, unknown> | undefined = getInlineContext,
): JsonLdDocumentLoader {
  return async (url: string) => {
    const inlineContext = inlineContextFor(url)
    if (inlineContext) {
      return { contextUrl: null, documentUrl: url, document: inlineContext }
    }

    return documentLoader(url)
  }
}

/**
 * Why the document cannot be fully covered by a JSON-LD signature, or undefined when it can. A term that no context
 * defines is dropped before signing, so its value could be changed without breaking the signature.
 */
export async function findUndefinedTerms(
  document: JsonObject,
  documentLoader: JsonLdDocumentLoader,
): Promise<Error | undefined> {
  const { proof: _proof, ...signedPart } = document
  try {
    await vcLibraries.jsonld.expand(signedPart, { documentLoader, safe: true })
    return undefined
  } catch (error) {
    const event = (error as { details?: { event?: { message?: string; details?: Record<string, unknown> } } }).details
      ?.event
    if (!event) return error as Error
    const { property, value } = event.details ?? {}
    const name = property ?? value
    return new Error(
      `${event.message ?? 'A term is not defined'}${typeof name === 'string' ? ` ("${name}")` : ''}. Define every term in "@context", otherwise the signature does not cover it.`,
    )
  }
}

/**
 * Verifies with the published `credentials/v2` context and, when that fails, with the draft this agent used to sign
 * with. A document with undefined terms never passes on the published context, which would not cover them.
 */
export async function verifyWithV2Contexts<Result extends { isValid: boolean; error?: Error }>(
  document: JsonObject,
  baseLoader: JsonLdDocumentLoader,
  verify: (documentLoader: JsonLdDocumentLoader) => Promise<Result>,
): Promise<Result | { isValid: false; error: Error }> {
  const published = withInlineContexts(baseLoader)
  const undefinedTerms = await findUndefinedTerms(document, published)
  const result = undefinedTerms ? { isValid: false as const, error: undefinedTerms } : await verify(published)
  if (result.isValid) return result

  const draftResult = await verify(withInlineContexts(baseLoader, getDraftInlineContext))
  return draftResult.isValid ? draftResult : result
}
