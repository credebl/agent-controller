import type { SdJwtVcSignCredentialOptions, SdJwtVcSignResponse } from '../controllers/types'
import type { AgentContext, IDisclosureFrame, SdJwtVcApi } from '@credo-ts/core'

import { getDidX509Certificates } from '../controllers/x509/didX509.utils'
import { BadRequestError } from '../errors/errors'

/** Claims a verifier must always see, so they can never be selectively disclosable (SD-JWT VC, section 2.2.2.3). */
const ALWAYS_DISCLOSED_CLAIMS = ['iss', 'nbf', 'exp', 'cnf', 'vct', 'status']

/**
 * Signs an SD-JWT VC outside any exchange protocol and returns it in compact form. The issuer (`iss`) is always
 * the DID of `verificationMethod`. Without `holder` the credential is not bound to a key.
 */
export async function signSdJwtVcCredential(
  agentContext: AgentContext,
  sdJwtVcApi: SdJwtVcApi,
  input: SdJwtVcSignCredentialOptions,
): Promise<SdJwtVcSignResponse> {
  assertValidOptions(input)
  const { verificationMethod, payload, disclosureFrame, holder } = input

  const signed = await sdJwtVcApi.sign({
    issuer: {
      method: 'did',
      didUrl: verificationMethod,
      // The chain is what a verifier resolves a did:x509 with
      ...(verificationMethod.startsWith('did:x509:') && {
        x5c: await getDidX509Certificates(agentContext, didOf(verificationMethod)),
      }),
    },
    holder: holder && { method: 'did', didUrl: holder.didUrl },
    payload,
    disclosureFrame: disclosureFrame as IDisclosureFrame | undefined,
  })

  return { credential: signed.compact }
}

function assertValidOptions({ verificationMethod, payload, disclosureFrame, holder }: SdJwtVcSignCredentialOptions) {
  if (!isDidUrl(verificationMethod)) {
    throw new BadRequestError(
      '"verificationMethod" must be the DID URL of the signing key, e.g. "did:web:a.com#key-1".',
    )
  }
  if (!isObject(payload)) {
    throw new BadRequestError('Missing "payload" for SD-JWT VC signing.')
  }
  if (typeof payload.vct !== 'string' || !payload.vct) {
    throw new BadRequestError('"payload.vct" must be a non-empty string.')
  }
  // Credo replaces both without a word, so a caller who sets them would get something else than asked for
  if (payload.iss !== undefined && payload.iss !== didOf(verificationMethod)) {
    throw new BadRequestError('"payload.iss" must be the DID of "verificationMethod".')
  }
  if (payload.cnf !== undefined) {
    throw new BadRequestError('"payload.cnf" is not accepted, use "holder" to bind the credential to a key.')
  }
  for (const claim of ['iat', 'nbf', 'exp']) {
    if (payload[claim] !== undefined && !Number.isInteger(payload[claim])) {
      throw new BadRequestError(`"payload.${claim}" must be a whole number of seconds since 1970.`)
    }
  }
  if (payload.nbf !== undefined && payload.exp !== undefined && Number(payload.nbf) >= Number(payload.exp)) {
    throw new BadRequestError('"payload.nbf" must be before "payload.exp".')
  }
  if (disclosureFrame !== undefined) {
    if (!isObject(disclosureFrame) || (disclosureFrame._sd !== undefined && !Array.isArray(disclosureFrame._sd))) {
      throw new BadRequestError('"disclosureFrame" must be an object whose "_sd" is an array of claim names.')
    }
    const reserved = ((disclosureFrame._sd ?? []) as unknown[]).filter((claim) =>
      ALWAYS_DISCLOSED_CLAIMS.includes(claim as string),
    )
    if (reserved.length > 0) {
      throw new BadRequestError(`These claims cannot be selectively disclosable: ${reserved.join(', ')}.`)
    }
  }
  if (holder !== undefined && !(holder?.method === 'did' && isDidUrl(holder.didUrl))) {
    throw new BadRequestError('"holder" must be { "method": "did", "didUrl": "<DID URL of the holder key>" }.')
  }
}

function didOf(didUrl: string): string {
  return didUrl.split('#')[0]
}

function isDidUrl(value: unknown): value is string {
  return typeof value === 'string' && /^did:[a-z0-9]+:[^#\s]+#\S+$/.test(value)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
