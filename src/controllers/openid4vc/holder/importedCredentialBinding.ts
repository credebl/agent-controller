import type { ImportedCredentialHolderBinding } from '../types/holder.types'
import type { AgentContext, SdJwtVcHolderBinding } from '@credo-ts/core'

import { DidsApi, Kms, getPublicJwkFromVerificationMethod, tryParseDid } from '@credo-ts/core'

import { BadRequestError } from '../../../errors/errors'
import { verificationMethodsById } from '../../did/didWebImport'

/**
 * Finds the wallet key an SD-JWT VC is bound to through its `cnf` claim. Without that key the credential could be
 * stored but never presented, so a missing key is an error. `undefined` means the credential has no `cnf`.
 */
export async function resolveSdJwtHolderBinding(
  agentContext: AgentContext,
  holder: SdJwtVcHolderBinding | undefined,
): Promise<{ binding: ImportedCredentialHolderBinding; kmsKeyId?: string }> {
  if (!holder) return { binding: { method: 'none' } }

  if (holder.method === 'did') {
    await assertWalletHasDidKey(agentContext, holder.didUrl)
    return { binding: { method: 'did', id: holder.didUrl } }
  }

  const kmsKeyId = await findKmsKeyId(agentContext, holder.jwk)
  if (!kmsKeyId) {
    throw new BadRequestError(
      "The credential is bound to a key ('cnf.jwk') that is not in this wallet, so it could not be presented",
    )
  }
  return { binding: { method: 'jwk' }, kmsKeyId }
}

/**
 * Checks that the wallet can sign as the subject of a W3C credential. A credential without a subject id has no
 * holder binding. A subject id that is not a DID names a holder who cannot prove it, which no presentation supports.
 *
 * `requireEd25519` is for JSON-LD credentials, whose presentations can only be signed with an Ed25519 key.
 */
export async function resolveSubjectHolderBinding(
  agentContext: AgentContext,
  subjectIds: string[],
  { requireEd25519 = false } = {},
): Promise<ImportedCredentialHolderBinding> {
  // Credo signs a presentation as the first subject
  const [subjectId] = subjectIds
  if (subjectId === undefined) return { method: 'none' }

  const did = tryParseDid(subjectId)?.did
  if (!did) {
    throw new BadRequestError(
      `The credential's subject id '${subjectId}' is not a DID, so this wallet could not prove it is the holder`,
    )
  }
  // Credo signs with the first authentication key of the DID, also when the subject id names another key
  const publicJwk = await assertWalletHasDidKey(agentContext, did)
  if (requireEd25519 && !publicJwk.is(Kms.Ed25519PublicJwk)) {
    throw new BadRequestError(
      `The credential is bound to '${subjectId}', whose authentication key is not an Ed25519 key. A JSON-LD ` +
        'credential can only be presented with an Ed25519 key.',
    )
  }
  return { method: 'did', id: subjectId }
}

/** `didUrl` is a verification method id, or a bare DID for its first authentication key. */
async function assertWalletHasDidKey(agentContext: AgentContext, didUrl: string): Promise<Kms.PublicJwk> {
  const did = tryParseDid(didUrl)?.did
  const didsApi = agentContext.resolve(DidsApi)
  let publicJwk: Kms.PublicJwk | undefined
  try {
    if (!did) throw new Error('Not a DID')
    let verificationMethodId = didUrl
    if (!didUrl.includes('#')) {
      const { didDocument } = await didsApi.resolveCreatedDidDocumentWithKeys(did)
      const [authentication] = didDocument.findVerificationMethodsByPurpose(['authentication'])
      verificationMethodId = authentication.id.startsWith('#') ? `${did}${authentication.id}` : authentication.id
    }
    publicJwk = (await didsApi.resolveVerificationMethodFromCreatedDidRecord(verificationMethodId)).publicJwk
  } catch (error) {
    agentContext.config.logger.debug(`No wallet key for holder '${didUrl}': ${(error as Error).message}`)
  }

  if (!publicJwk?.keyId || !(await hasKey(agentContext, publicJwk.keyId))) {
    throw new BadRequestError(
      `The credential is bound to '${didUrl}', whose key is not in this wallet, so it could not be presented. ` +
        'Create or import that DID first.',
    )
  }
  return publicJwk
}

/** The KMS id of a public key. The KMS cannot search by public key, so the keys of the wallet's DIDs are compared. */
async function findKmsKeyId(agentContext: AgentContext, publicJwk: Kms.PublicJwk): Promise<string | undefined> {
  if (await hasKey(agentContext, publicJwk.legacyKeyId)) return publicJwk.legacyKeyId

  const didsApi = agentContext.resolve(DidsApi)
  for (const { did } of await didsApi.getCreatedDids()) {
    try {
      const { didDocument, keys } = await didsApi.resolveCreatedDidDocumentWithKeys(did)
      for (const verificationMethod of verificationMethodsById(didDocument).values()) {
        if (!getPublicJwkFromVerificationMethod(verificationMethod).equals(publicJwk)) continue
        const key = keys?.find(({ didDocumentRelativeKeyId }) =>
          verificationMethod.id.endsWith(didDocumentRelativeKeyId),
        )
        if (key && (await hasKey(agentContext, key.kmsKeyId))) return key.kmsKeyId
      }
    } catch (error) {
      // One DID that cannot be read, e.g. with an unsupported key type, must not hide the others
      agentContext.config.logger.debug(`Skipping '${did}' in holder key lookup: ${(error as Error).message}`)
    }
  }
  return undefined
}

async function hasKey(agentContext: AgentContext, keyId: string): Promise<boolean> {
  try {
    await agentContext.resolve(Kms.KeyManagementApi).getPublicKey({ keyId })
    return true
  } catch (error) {
    if (error instanceof Kms.KeyManagementKeyNotFoundError) return false
    throw error
  }
}
