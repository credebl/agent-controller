import type { SdJwtVcSignCredentialOptions, SdJwtVcSignResponse } from '../controllers/types'
import type { AgentContext, DidsApi, IDisclosureFrame, SdJwtVcApi } from '@credo-ts/core'

import { getDidX509Certificates } from '../controllers/x509/didX509.utils'
import { BadRequestError } from '../errors/errors'

/** Claims a verifier must always see, so they can never be selectively disclosable (SD-JWT VC, section 2.2.2.3). */
const ALWAYS_DISCLOSED_CLAIMS = new Set<unknown>(['iss', 'nbf', 'exp', 'cnf', 'vct', 'status'])

/** Every decoy costs a hash, so a small request must not be able to ask for any number of them. */
const MAX_DECOYS = 100

/** Names SD-JWT uses itself, which a verifier would not read as claims. */
const SD_JWT_KEYWORDS = new Set(['_sd', '_sd_alg', '...'])

/**
 * Signs an SD-JWT VC outside any exchange protocol and returns it in compact form. The issuer (`iss`) is always
 * the DID of `verificationMethod`. Without `holder` the credential is not bound to a key.
 */
export async function signSdJwtVcCredential(
  agentContext: AgentContext,
  { sdJwtVc, dids }: { sdJwtVc: SdJwtVcApi; dids: DidsApi },
  input: SdJwtVcSignCredentialOptions,
): Promise<SdJwtVcSignResponse> {
  assertValidOptions(input)
  const { verificationMethod, payload, disclosureFrame, holder } = input
  await assertKeysExist(dids, verificationMethod, holder?.didUrl)

  const signed = await sdJwtVc.sign({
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

/** Credo reports a key it cannot find as an internal error, although it is the caller who named it. */
async function assertKeysExist(dids: DidsApi, verificationMethod: string, holderDidUrl?: string) {
  const { didDocument } = await dids.resolveCreatedDidDocumentWithKeys(didOf(verificationMethod))
  try {
    didDocument.dereferenceKey(verificationMethod)
  } catch (error) {
    throw new BadRequestError(`"verificationMethod" is not a key of its DID: ${(error as Error).message}`)
  }
  if (holderDidUrl === undefined) return
  try {
    const holderDocument = await dids.resolveDidDocument(holderDidUrl)
    holderDocument.dereferenceKey(holderDidUrl, ['assertionMethod'])
  } catch (error) {
    throw new BadRequestError(`"holder.didUrl" cannot be resolved to a key: ${(error as Error).message}`)
  }
}

function assertValidOptions({ verificationMethod, payload, disclosureFrame, holder }: SdJwtVcSignCredentialOptions) {
  if (!isDidUrl(verificationMethod)) {
    throw new BadRequestError(
      '"verificationMethod" must be the DID URL of the signing key, e.g. "did:web:a.com#key-1".',
    )
  }
  assertValidPayload(payload, didOf(verificationMethod))
  // Credo adds `iat` when it is missing, so it can be hidden as well
  assertValidDisclosureFrame(disclosureFrame, { iat: undefined, ...payload })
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
  assertNoSdJwtKeywords(payload)
}

function assertNoSdJwtKeywords(value: unknown) {
  if (typeof value !== 'object' || value === null) return
  for (const [name, nested] of Object.entries(value)) {
    if (SD_JWT_KEYWORDS.has(name)) {
      throw new BadRequestError(`"payload" cannot have a claim named "${name}", SD-JWT uses that name itself.`)
    }
    assertNoSdJwtKeywords(nested)
  }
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
  // A frame of its own could hide what is inside the claim, e.g. `status_list`, and with it a revocation
  const { _sd = [], ...nestedFrames } = disclosureFrame as { _sd?: unknown[] }
  const reserved = [..._sd, ...Object.keys(nestedFrames)].filter((claim) => ALWAYS_DISCLOSED_CLAIMS.has(claim))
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
  // The SD-JWT library takes these for claims that are already there, and refuses the disclosure
  const inherited = _sd.filter((name) => typeof name === 'string' && name in Object.prototype)
  if (inherited.length > 0) {
    throw new BadRequestError(`Claims with these names cannot be selectively disclosable: ${inherited.join(', ')}.`)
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
  return typeof value === 'string' && /^did:[a-z0-9]+:[^#/?\s]+#\S+$/.test(value)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
