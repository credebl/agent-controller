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

import { isDeepStrictEqual } from 'node:util'

import {
  ClaimFormat,
  JsonTransformer,
  W3cV2Credential,
  W3cV2CredentialService,
  W3cV2DataIntegrityVerifiableCredential,
  W3cV2JwtVerifiableCredential,
  W3cV2Presentation,
} from '@credo-ts/core'

import { CREDENTIALS_V2_CONTEXT_URL, STATUS_V1_CONTEXT_URL } from '../src/vc-jsonld/constants'
import { getInlineContext } from '../src/vc-jsonld/contexts'
import { withInlineContexts } from '../src/vc-jsonld/documentLoader'
import { signV2Credential } from '../src/vc-jsonld/signV2Credential'
import { verifyV2Credential } from '../src/vc-jsonld/verifyV2Credential'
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

    console.log('\n[6] Ed25519Signature2020 with did:key Ed25519 is refused')
    let mismatch = ''
    try {
      await signV2Credential(agent.context, { credential, verificationMethod, proofType: 'Ed25519Signature2020' })
    } catch (error) {
      mismatch = (error as Error).message
    }
    assert(
      mismatch.includes("can't be verified with the Ed25519VerificationKey2018"),
      'Ed25519Signature2020 is not signed with an Ed25519VerificationKey2018',
    )

    console.log('\n[7] status/v1 alongside credentials/v2 (Documented conflict)')
    let conflictThrown = false
    try {
      await signV2Credential(agent.context, {
        credential: {
          ...statusCredential,
          id: 'https://example.com/status-lists/2',
          '@context': [CREDENTIALS_V2_CONTEXT_URL, STATUS_V1_CONTEXT_URL],
        },
        verificationMethod,
      })
    } catch (error) {
      conflictThrown = (error as Error).message.includes('protected term')
    }
    assert(conflictThrown, 'credentials/v2 + status/v1 fails with a protected term redefinition')

    console.log('\n[8] unsupported proof type returns an invalid result')
    const unsupportedProof: JsonObject = {
      ...signed,
      proof: { ...(signed.proof as JsonObject), type: 'JsonWebSignature2020' },
    }
    const unsupportedResult = await verifyV2Credential(agent.context, { credential: unsupportedProof })
    assert(!unsupportedResult.isValid, 'unsupported proof type does not verify')
    assert(
      unsupportedResult.error?.message.includes('Unsupported VCDM 2.0 proof type') === true,
      'unsupported proof type reports the reason',
    )
    const malformedProof: JsonObject = { ...signed, proof: { type: 'DataIntegrityProof' } }
    const malformedResult = await verifyV2Credential(agent.context, { credential: malformedProof })
    assert(!malformedResult.isValid && malformedResult.error, 'malformed DataIntegrityProof does not verify')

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

    console.log('\n[10] Ed25519 key published as JsonWebKey2020 (did:jwk)')
    const createdJwk = await agent.dids.create({
      method: 'jwk',
      options: { createKey: { type: { kty: 'OKP', crv: 'Ed25519' } } },
    })
    const jwkDid = createdJwk.didState.did as string
    const jwkMethod = createdJwk.didState.didDocument?.verificationMethod?.[0]
    assert(jwkMethod?.type === 'JsonWebKey2020', 'did:jwk uses a JsonWebKey2020 verification method')
    // vc-js adds the proof to the object it signs, so the one from [4] is dropped here
    const { proof: _previousProof, ...unsignedStatus } = statusCredential
    const jwkCredential: JsonObject = { ...unsignedStatus, issuer: jwkDid }
    const jwkSigned = await signV2Credential(agent.context, {
      credential: jwkCredential,
      verificationMethod: `${jwkDid}#0`,
    })
    const { proof: jwkProof, ...jwkUnsigned } = jwkSigned as JsonObject
    assert((jwkProof as JsonObject).cryptosuite === 'eddsa-jcs-2022', 'signed with eddsa-jcs-2022')
    assert(isDeepStrictEqual(jwkUnsigned, jwkCredential), 'signing keeps the credential unchanged')
    const jwkVerified = await verifyV2Credential(agent.context, { credential: jwkSigned as JsonObject })
    assert(jwkVerified.isValid, 'eddsa-jcs-2022 status list credential verifies')
    const jwkTampered: JsonObject = { ...(jwkSigned as JsonObject), id: 'https://example.com/status-lists/2' }
    const jwkBad = await verifyV2Credential(agent.context, { credential: jwkTampered })
    assert(!jwkBad.isValid, 'tampered eddsa-jcs-2022 status list credential rejected')
    let refusal = ''
    try {
      await signV2Credential(agent.context, {
        credential: jwkCredential,
        verificationMethod: `${jwkDid}#0`,
        proofType: 'Ed25519Signature2018',
      })
    } catch (error) {
      refusal = (error as Error).message
    }
    assert(refusal.includes("can't be verified with the JsonWebKey2020"), 'Ed25519Signature2018 is refused')

    console.log('\n[11] validity period, for each proof')
    const day = 24 * 60 * 60 * 1000
    const inDays = (days: number) => new Date(Date.now() + days * day).toISOString()
    const periods: Array<[string, JsonObject, boolean]> = [
      ['current', { validFrom: inDays(-2), validUntil: inDays(1) }, true],
      ['without dates', {}, true],
      ['expired', { validFrom: inDays(-2), validUntil: inDays(-1) }, false],
      ['not valid yet', { validFrom: inDays(1) }, false],
      ['with an unreadable validUntil', { validUntil: 'tomorrow' }, false],
    ]
    const signers = [
      { proof: 'Ed25519Signature2018', issuer: did, method: verificationMethod },
      { proof: 'eddsa-jcs-2022', issuer: jwkDid, method: `${jwkDid}#0` },
    ]
    for (const { proof, issuer, method } of signers) {
      for (const [name, dates, expected] of periods) {
        let accepted = false
        try {
          const credential = await signV2Credential(agent.context, {
            credential: {
              '@context': [CREDENTIALS_V2_CONTEXT_URL],
              type: ['VerifiableCredential'],
              issuer,
              credentialSubject: { id: did },
              ...dates,
            },
            verificationMethod: method,
          })
          const result = await verifyV2Credential(agent.context, { credential: credential as JsonObject })
          accepted = result.isValid
          if (!accepted) assert(result.error, `${proof}: the result says why it is rejected (${name})`)
        } catch (error) {
          console.log(`  signing refused: ${(error as Error).message.slice(0, 120)}`)
        }
        assert(accepted === expected, `${proof}: credential ${name} is ${expected ? 'accepted' : 'rejected'}`)
      }
    }

    const expiredCredential = await signV2Credential(agent.context, {
      credential: {
        '@context': [CREDENTIALS_V2_CONTEXT_URL],
        type: ['VerifiableCredential'],
        issuer: jwkDid,
        credentialSubject: { id: did },
        validUntil: inDays(-1),
      },
      verificationMethod: `${jwkDid}#0`,
    })
    const presentation = await v2JwtCredentialService.signPresentation(agent.context, {
      format: ClaimFormat.DiVp,
      presentation: new W3cV2Presentation({
        holder: did,
        verifiableCredential: [W3cV2DataIntegrityVerifiableCredential.fromObject(expiredCredential as never)],
      }),
      cryptosuite: 'eddsa-jcs-2022',
      verificationMethod,
      challenge: 'challenge',
      domain: 'domain',
    })
    const presented = await v2JwtCredentialService.verifyPresentation(agent.context, {
      presentation,
      challenge: 'challenge',
      domain: 'domain',
    })
    assert(presented.presentation.isValid, 'the presentation proof itself is valid')
    assert(!presented.isValid, 'an expired eddsa-jcs-2022 credential is rejected in a presentation')

    console.log('\nALL SPIKE CHECKS PASSED')
  } finally {
    await agent.shutdown()
  }
}

main().catch((error) => {
  console.error('\nSPIKE FAILED:\n', error)
  process.exit(1)
})
