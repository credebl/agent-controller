/**
 * Phase 0 spike / smoke test for VCDM 2.0 (`ldp_vc`) JSON-LD signing and verification.
 *
 * Credo 0.6.2 is ESM-only (`.mjs`, no `require` condition) and `bun test` preloads the
 * module graph with Bun's resolver, which cannot load it the same way. This smoke test is
 * therefore executed directly with Node's native `require(esm)` support via ts-node:
 *
 *   bun run test:vc-jsonld
 *
 * It validates that a VCDM 2.0 `ldp_vc` credential can be signed and verified using
 * Credo's low-level Data Integrity primitives (see `src/vc-jsonld`).
 */
import type { JsonObject } from '@credo-ts/core'

import {
  ClaimFormat,
  JsonTransformer,
  W3cV2Credential,
  W3cV2CredentialService,
  W3cV2JwtVerifiableCredential,
} from '@credo-ts/core'

import { CREDENTIALS_V2_CONTEXT_URL, STATUS_V1_CONTEXT_URL } from '../src/vc-jsonld/constants'
import { getInlineContext } from '../src/vc-jsonld/contexts'
import { withInlineContexts } from '../src/vc-jsonld/documentLoader'
import { signV2Credential } from '../src/vc-jsonld/signV2Credential'
import { signV2Presentation, verifyV2Presentation } from '../src/vc-jsonld/v2Presentation'
import { verifyV2Credential } from '../src/vc-jsonld/verifyV2Credential'
import * as draftSigned from './fixtures/draftV2ContextSigned.json'
import { assert, createSmokeAgent, uuid } from './smokeTestHelpers'

async function main(): Promise<void> {
  const agent = createSmokeAgent({
    label: 'v2-jsonld-smoke',
    storeId: `v2-smoke-${uuid()}`,
    storeKey: 'v2-jsonld-smoke-key',
  })

  await agent.initialize()

  try {
    const created = await agent.dids.create({
      method: 'key',
      options: { createKey: { type: { kty: 'OKP', crv: 'Ed25519' } } },
    })
    const did = created.didState.did as string
    const verificationMethod = created.didState.didDocument?.assertionMethod?.[0] as string
    console.log('did:', did)
    console.log('vm type:', (created.didState.didDocument as any)?.verificationMethod?.[0]?.type)

    console.log('\n[1] inline contexts')
    assert(getInlineContext(CREDENTIALS_V2_CONTEXT_URL), 'credentials/v2 served inline')
    assert(getInlineContext(STATUS_V1_CONTEXT_URL), 'status/v1 served inline')
    const delegatedUrls: string[] = []
    const networkLoader = async (url: string) => {
      delegatedUrls.push(url)
      return { documentUrl: url, contextUrl: null, document: {} }
    }
    const inlineLoader = withInlineContexts(networkLoader)
    const inlineResult = await inlineLoader(STATUS_V1_CONTEXT_URL)
    assert(inlineResult.document === getInlineContext(STATUS_V1_CONTEXT_URL), 'loader wrapper serves status/v1 inline')
    await inlineLoader('https://example.com/unknown-context')
    assert(
      delegatedUrls.length === 1 && delegatedUrls[0] === 'https://example.com/unknown-context',
      'loader wrapper delegates unknown URLs',
    )

    console.log('\n[2] sign + verify VCDM 2.0 ldp_vc')
    const credential: JsonObject = {
      '@context': [CREDENTIALS_V2_CONTEXT_URL],
      id: `urn:uuid:${uuid()}`,
      type: ['VerifiableCredential'],
      issuer: did,
      validFrom: new Date().toISOString(),
      credentialSubject: { id: 'did:example:subject', name: 'Alice' },
    }
    const signed = await signV2Credential(agent.context, { credential, verificationMethod })
    assert((signed.proof as JsonObject)?.type === 'Ed25519Signature2018', 'proof type Ed25519Signature2018')
    const verified = await verifyV2Credential(agent.context, { credential: signed as JsonObject })
    assert(verified.isValid, 'signed V2 credential verifies')
    if (!verified.isValid) console.log('  verify error:', verified.error)

    console.log('\n[3] tamper detection')
    const tampered: JsonObject = { ...signed, credentialSubject: { id: 'did:example:subject', name: 'Mallory' } }
    const bad = await verifyV2Credential(agent.context, { credential: tampered })
    assert(!bad.isValid, 'tampered credential rejected')

    console.log('\n[4] BitstringStatusListCredential (credentials/v2 provides the Bitstring terms)')
    const statusCredential: JsonObject = {
      '@context': [CREDENTIALS_V2_CONTEXT_URL],
      id: 'https://example.com/status-lists/1',
      type: ['VerifiableCredential', 'BitstringStatusListCredential'],
      issuer: did,
      validFrom: new Date().toISOString(),
      credentialSubject: {
        id: 'https://example.com/status-lists/1#list',
        type: 'BitstringStatusList',
        statusPurpose: 'revocation',
        encodedList: 'uH4sIAAAAAAAAA-3BMQ0AAAgDsPm_BQcQ7KCqAAAAAAAAAAAAAAAAAOA3Aw',
      },
    }
    const signedStatus = (await signV2Credential(agent.context, {
      credential: statusCredential,
      verificationMethod,
    })) as JsonObject
    const statusVerified = await verifyV2Credential(agent.context, { credential: signedStatus })
    assert(statusVerified.isValid, 'status list credential verifies')

    console.log('\n[5] credential with BitstringStatusListEntry credentialStatus')
    const withStatus: JsonObject = {
      '@context': [CREDENTIALS_V2_CONTEXT_URL],
      id: `urn:uuid:${uuid()}`,
      type: ['VerifiableCredential'],
      issuer: did,
      validFrom: new Date().toISOString(),
      credentialSubject: { id: 'did:example:subject', name: 'Alice' },
      credentialStatus: {
        id: 'https://example.com/status-lists/1#7',
        type: 'BitstringStatusListEntry',
        statusPurpose: 'revocation',
        statusListIndex: '7',
        statusListCredential: 'https://example.com/status-lists/1',
      },
    }
    const signedWithStatus = (await signV2Credential(agent.context, {
      credential: withStatus,
      verificationMethod,
    })) as JsonObject
    const wsVerified = await verifyV2Credential(agent.context, { credential: signedWithStatus })
    assert(wsVerified.isValid, 'credential with status entry verifies')

    console.log('\n[6] Ed25519Signature2020 with did:key Ed25519 (Documented limitation)')
    const signed2020 = (await signV2Credential(agent.context, {
      credential: { ...credential, id: `urn:uuid:${uuid()}` },
      verificationMethod,
      proofType: 'Ed25519Signature2020',
    })) as JsonObject
    const v2020 = await verifyV2Credential(agent.context, { credential: signed2020 })
    assert(!v2020.isValid, 'Ed25519Signature2020 signs but fails verification with Ed25519VerificationKey2018 VM')

    console.log('\n[7] status/v1 alongside credentials/v2')
    const signedBoth = await signV2Credential(agent.context, {
      credential: {
        ...statusCredential,
        id: 'https://example.com/status-lists/2',
        '@context': [CREDENTIALS_V2_CONTEXT_URL, STATUS_V1_CONTEXT_URL],
      },
      verificationMethod,
    })
    const bothVerified = await verifyV2Credential(agent.context, { credential: signedBoth as JsonObject })
    assert(bothVerified.isValid, 'credentials/v2 + status/v1 signs and verifies')

    console.log('\n[8] unsupported proof type returns an invalid result')
    const unsupportedProof: JsonObject = {
      ...signed,
      proof: { ...((signed.proof as JsonObject) ?? {}), type: 'DataIntegrityProof' },
    }
    const unsupportedResult = await verifyV2Credential(agent.context, { credential: unsupportedProof })
    assert(!unsupportedResult.isValid, 'unsupported proof type does not verify')
    assert(
      unsupportedResult.error?.message.includes('Unsupported VCDM 2.0 proof type') === true,
      'unsupported proof type reports the reason',
    )

    console.log('\n[9] jwt_vc_json-ld (VCDM 2.0 payload inside a JWT, via Credo V2 service)')
    const v2JwtCredentialService = agent.context.dependencyManager.resolve(W3cV2CredentialService)
    const v2Credential = JsonTransformer.fromJSON(
      {
        '@context': [CREDENTIALS_V2_CONTEXT_URL],
        id: `urn:uuid:${uuid()}`,
        type: ['VerifiableCredential'],
        issuer: did,
        validFrom: new Date().toISOString(),
        credentialSubject: { id: 'did:example:subject', name: 'Alice' },
      },
      W3cV2Credential,
    )
    const signedJwt = await v2JwtCredentialService.signCredential(agent.context, {
      format: ClaimFormat.JwtW3cVc,
      credential: v2Credential,
      verificationMethod,
      alg: 'EdDSA',
    })
    assert(signedJwt.encoded.split('.').length === 3, 'jwt_vc_json-ld produced a compact JWS')
    const jwtVerified = await v2JwtCredentialService.verifyCredential(agent.context, {
      credential: W3cV2JwtVerifiableCredential.fromCompact(signedJwt.encoded),
    })
    assert(jwtVerified.isValid, 'jwt_vc_json-ld verifies')

    console.log('\n[10] terms the contexts do not define')
    const undefinedTerm = {
      ...credential,
      credentialSubject: { id: 'did:example:subject', invoiceNumber: 'INV-1' },
    }
    const refusal = await signV2Credential(agent.context, { credential: undefinedTerm, verificationMethod }).then(
      () => undefined,
      (error) => error,
    )
    assert(
      refusal?.statusCode === 400 && refusal.message.includes('invoiceNumber'),
      'signing is refused, naming the term',
    )
    const added = { ...signed, credentialSubject: { ...(signed.credentialSubject as JsonObject), invoiceNumber: 'X' } }
    const addedResult = await verifyV2Credential(agent.context, { credential: added as JsonObject })
    assert(!addedResult.isValid, 'an undefined claim added after signing does not verify')

    console.log('\n[11] signed with the draft credentials/v2 context by earlier versions')
    for (const [name, old] of Object.entries({
      'status list': draftSigned.statusList,
      credential: draftSigned.credential,
    }) as Array<[string, any]>) {
      const result = await verifyV2Credential(agent.context, { credential: old })
      assert(result.isValid, `${name} still verifies`)
      const changed = JSON.parse(JSON.stringify(old))
      if (name === 'status list') changed.credentialSubject.encodedList = 'uAAAA'
      else changed.credentialSubject.invoiceNumber = 'INV-2'
      assert(!(await verifyV2Credential(agent.context, { credential: changed })).isValid, `altered ${name} is rejected`)
    }

    console.log('\n[12] presentations of new and old credentials')
    const own = (await signV2Credential(agent.context, {
      credential: { ...credential, credentialSubject: { id: did, name: 'Alice' } },
      verificationMethod,
    })) as JsonObject
    for (const [name, vc, valid] of [
      ['new', own, true],
      ['old', { ...draftSigned.credential, credentialSubject: draftSigned.credential.credentialSubject }, false],
    ] as Array<[string, any, boolean]>) {
      const vp = await signV2Presentation(agent.context, { credentials: [vc], verificationMethod, challenge: 'c1' })
      const result = await verifyV2Presentation(agent.context, { presentation: vp, challenge: 'c1' })
      // The old one is about someone else, so it gets past the proofs and stops at the holder check.
      assert(
        valid ? result.isValid : result.error?.message.includes('does not authenticate the credentialSubject') === true,
        `${name} credential: proofs verify in a presentation`,
      )
      const wrong = await verifyV2Presentation(agent.context, { presentation: vp, challenge: 'c2' })
      assert(!wrong.isValid && !wrong.error?.message.includes('credentialSubject'), `${name}: wrong challenge rejected`)
    }

    console.log('\nALL SPIKE CHECKS PASSED')
  } finally {
    await agent.shutdown()
  }
}

main().catch((error) => {
  console.error('\nSPIKE FAILED:\n', error)
  process.exit(1)
})
