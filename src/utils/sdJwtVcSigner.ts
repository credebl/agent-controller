import type { SdJwtVcSignCredentialOptions, SdJwtVcSignResponse } from '../controllers/types'
import type { AgentContext, IDisclosureFrame, SdJwtVcApi } from '@credo-ts/core'

import { getDidX509Certificates } from '../controllers/x509/didX509.utils'
import { BadRequestError } from '../errors/errors'

/** Claims a verifier must always see, so they can never be selectively disclosable (SD-JWT VC, section 2.2.2.3). */
const ALWAYS_DISCLOSED_CLAIMS = new Set<unknown>(['iss', 'nbf', 'exp', 'cnf', 'vct', 'status'])

/** Every decoy costs a hash, so a small request must not be able to ask for any number of them. */
const MAX_DECOYS = 100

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
  assertValidPayload(payload, didOf(verificationMethod))
  assertValidDisclosureFrame(disclosureFrame, payload)
  if (holder !== undefined && !(holder?.method === 'did' && isDidUrl(holder.didUrl))) {
    throw new BadRequestError('"holder" must be { "method": "did", "didUrl": "<DID URL of the holder key>" }.')
  }
}

function assertValidPayload(payload: unknown, issuerDid: string) {
  if (!isObject(payload)) {
    throw new BadRequestError('Missing "payload" for SD-JWT VC signing.')
  }
  if (typeof payload.vct !== 'string' || !payload.vct) {
    throw new BadRequestError('"payload.vct" must be a non-empty string.')
  }
  // Credo replaces both without a word, so a caller who sets them would get something else than asked for
  if (payload.iss !== undefined && payload.iss !== issuerDid) {
    throw new BadRequestError('"payload.iss" must be the DID of "verificationMethod".')
  }
  if (payload.cnf !== undefined) {
    throw new BadRequestError('"payload.cnf" is not accepted, use "holder" to bind the credential to a key.')
  }
  assertValidTimes(payload)
}

function assertValidTimes(payload: Record<string, unknown>) {
  for (const claim of ['iat', 'nbf', 'exp']) {
    if (payload[claim] !== undefined && !Number.isInteger(payload[claim])) {
      throw new BadRequestError(`"payload.${claim}" must be a whole number of seconds since 1970.`)
    }
  }
  if (payload.nbf !== undefined && payload.exp !== undefined && Number(payload.nbf) >= Number(payload.exp)) {
    throw new BadRequestError('"payload.nbf" must be before "payload.exp".')
  }
}

function assertValidDisclosureFrame(disclosureFrame: unknown, payload: Record<string, unknown>) {
  if (disclosureFrame === undefined) return
  const decoys = assertValidFrame(disclosureFrame, payload, 'disclosureFrame')
  if (decoys > MAX_DECOYS) {
    throw new BadRequestError(`"disclosureFrame" can ask for at most ${MAX_DECOYS} decoys in total.`)
  }
  const reserved = ((disclosureFrame as { _sd?: unknown[] })._sd ?? []).filter((c) => ALWAYS_DISCLOSED_CLAIMS.has(c))
  if (reserved.length > 0) {
    throw new BadRequestError(`These claims cannot be selectively disclosable: ${reserved.join(', ')}.`)
  }
}

/**
 * Checks a frame and the frames in it against the claims they describe, and returns how many decoys they ask for.
 * The SD-JWT library does not: it leaves a misspelt claim visible and replaces a plain value that has a frame by `{}`.
 */
function assertValidFrame(frame: unknown, claims: unknown, path: string): number {
  if (typeof frame !== 'object' || frame === null) {
    throw new BadRequestError(`"${path}" must be an object.`)
  }
  if (typeof claims !== 'object' || claims === null) {
    throw new BadRequestError(`"${path}" does not match an object or array in "payload".`)
  }
  const { _sd = [], _sd_decoy = 0, ...nestedFrames } = frame as Record<string, unknown>
  const isClaim = (name: unknown) =>
    Array.isArray(claims)
      ? Number.isInteger(name) && Object.hasOwn(claims, name as number)
      : typeof name === 'string' && Object.hasOwn(claims, name)
  if (!Array.isArray(_sd) || !_sd.every(isClaim)) {
    throw new BadRequestError(`"${path}._sd" must be an array of claim names (or array indexes) that are in "payload".`)
  }
  if (!Number.isInteger(_sd_decoy) || (_sd_decoy as number) < 0) {
    throw new BadRequestError(`"${path}._sd_decoy" must be a whole number of 0 or more.`)
  }
  return Object.entries(nestedFrames).reduce((decoys, [name, nested]) => {
    const nestedClaims = Object.hasOwn(claims, name) ? (claims as Record<string, unknown>)[name] : undefined
    return decoys + assertValidFrame(nested, nestedClaims, `${path}.${name}`)
  }, _sd_decoy as number)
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
