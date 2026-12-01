import type { JsonObject, W3cV2CredentialRecordInstances, W3cV2VerifiableCredential } from '@credo-ts/core'

import { asArray, ClaimFormat, CredoError, W3cV2CredentialRecord } from '@credo-ts/core'

interface Vcdm2ResolvedCredential {
  issuerId: string
  credentialSubjectIds: string[]
  credentialSchemaIds: string[]
  contexts: string[]
  givenId?: string
  types: string[]
}

interface Vcdm2CredentialView {
  claimFormat: ClaimFormat
  securedCredential: JsonObject
  resolvedCredential: Vcdm2ResolvedCredential
}

function parseCredential(encoded: string): JsonObject {
  let parsed: unknown
  try {
    parsed = JSON.parse(encoded)
  } catch {
    throw new CredoError('Unable to decode VCDM 2.0 credential instance')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CredoError('VCDM 2.0 credential instance must be a JSON object')
  }
  return parsed as JsonObject
}

function resolveIssuerId(credential: JsonObject): string {
  const issuer = credential.issuer
  if (typeof issuer === 'string') return issuer
  if (issuer && typeof issuer === 'object' && typeof (issuer as JsonObject).id === 'string') {
    return (issuer as JsonObject).id as string
  }
  throw new CredoError('Unable to resolve VCDM 2.0 credential issuer')
}

function idsFromCredential(credential: JsonObject, key: string): string[] {
  return asArray(credential[key])
    .map((value) => (value && typeof value === 'object' ? (value as JsonObject).id : undefined))
    .filter((value): value is string => typeof value === 'string')
}

export class Vcdm2CredentialRecord extends W3cV2CredentialRecord {
  public get firstCredential(): W3cV2VerifiableCredential {
    const securedCredential = parseCredential(this.credentialInstances[0].credential)
    const resolvedCredential: Vcdm2ResolvedCredential = {
      issuerId: resolveIssuerId(securedCredential),
      credentialSubjectIds: idsFromCredential(securedCredential, 'credentialSubject'),
      credentialSchemaIds: idsFromCredential(securedCredential, 'credentialSchema'),
      contexts: asArray(securedCredential['@context']).filter(
        (context): context is string => typeof context === 'string',
      ),
      givenId: typeof securedCredential.id === 'string' ? securedCredential.id : undefined,
      types: asArray(securedCredential.type).filter((type): type is string => typeof type === 'string'),
    }

    return {
      claimFormat: ClaimFormat.LdpVc,
      securedCredential,
      resolvedCredential,
    } as unknown as W3cV2VerifiableCredential
  }

  public getTags(): ReturnType<W3cV2CredentialRecord['getTags']> {
    const firstCredential = this.firstCredential as unknown as Vcdm2CredentialView
    const { resolvedCredential } = firstCredential

    return {
      ...this._tags,
      issuerId: resolvedCredential.issuerId,
      subjectIds: resolvedCredential.credentialSubjectIds,
      schemaIds: resolvedCredential.credentialSchemaIds,
      contexts: resolvedCredential.contexts,
      givenId: resolvedCredential.givenId,
      claimFormat: firstCredential.claimFormat,
      types: resolvedCredential.types,
      multiInstanceState: this.multiInstanceState,
    } as ReturnType<W3cV2CredentialRecord['getTags']>
  }
}

export function createVcdm2CredentialRecord(credentials: JsonObject[]): Vcdm2CredentialRecord {
  if (credentials.length === 0) {
    throw new CredoError('Credential response did not include any credentials')
  }

  return new Vcdm2CredentialRecord({
    credentialInstances: credentials.map((credential) => ({
      credential: JSON.stringify(credential),
    })) as W3cV2CredentialRecordInstances,
  })
}
