/**
 * PILOT / SPIKE: ML-DSA (FIPS 204) issuer signatures for SD-JWT VC through the Node KMS backend.
 *
 * Needs the `@credo-ts/core` AKP / ML-DSA backport in `patches/` and Node 24.7+ (OpenSSL 3.5+). Run with:
 *
 *   bun run test:mldsa-node-kms
 *
 * It creates ML-DSA keys in the Node KMS, publishes them as `did:jwk`, issues SD-JWT VCs signed with ML-DSA, verifies
 * them through Credo, verifies the issuer JWS independently with `node:crypto`, and checks that tampering is rejected.
 * An ES256 holder key in Askar is used for key binding, which is the realistic intermediate step while wallets have no
 * ML-DSA keys of their own.
 */
import { AskarModule } from '@credo-ts/askar'
import {
  Agent,
  ConsoleLogger,
  DidsModule,
  ClaimFormat,
  JsonTransformer,
  JwkDidRegistrar,
  JwkDidResolver,
  KeyDidRegistrar,
  KeyDidResolver,
  W3cV2Credential,
  W3cV2DataIntegrityVerifiableCredential,
  Kms,
  LogLevel,
  TypedArrayEncoder,
} from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { askar } from '@openwallet-foundation/askar-nodejs'
import { createPublicKey, verify as nodeVerify } from 'node:crypto'

import { selectKmsBackendForCreate } from '../src/utils/kms/backend'
import { isNodeMlDsaAvailable, type MlDsaAlgorithm, PQC_PREVIEW_ENV } from '../src/utils/pqcPreview'
import { NODE_KMS_BACKEND, NodeKmsModule } from '../src/utils/kms/nodeKms'
import { assert, uuid } from './smokeTestHelpers'

const ALGORITHMS: MlDsaAlgorithm[] = ['ML-DSA-44', 'ML-DSA-65', 'ML-DSA-87']

function createAgent() {
  return new Agent({
    config: { label: 'mldsa-node-kms-smoke', logger: new ConsoleLogger(LogLevel.off) },
    dependencies: agentDependencies,
    modules: {
      askar: new AskarModule({
        askar,
        store: {
          id: `mldsa-${uuid()}`,
          key: 'mldsa-smoke-key',
          database: { type: 'sqlite', config: { inMemory: true } },
        },
      }),
      nodeKms: new NodeKmsModule(),
      dids: new DidsModule({
        registrars: [new JwkDidRegistrar(), new KeyDidRegistrar()],
        resolvers: [new JwkDidResolver(), new KeyDidResolver()],
      }),
    },
  })
}

function decodeJson(part: string) {
  return JSON.parse(TypedArrayEncoder.toUtf8String(TypedArrayEncoder.fromBase64Url(part)))
}

async function checkAlgorithm(
  agent: ReturnType<typeof createAgent>,
  alg: MlDsaAlgorithm,
  holderDidUrl: string,
): Promise<string> {
  console.log(`\n[2] ${alg}: key, did:jwk, SD-JWT VC`)
  const issuerKey = await agent.kms.createKey({ type: { kty: 'AKP', alg }, backend: NODE_KMS_BACKEND })
  const issuerPublicJwk = issuerKey.publicJwk as unknown as { kty: string; alg: string; pub: string }
  assert(issuerPublicJwk.kty === 'AKP' && issuerPublicJwk.alg === alg, `Node KMS created an AKP ${alg} key`)

  const fromKms = await agent.kms.getPublicKey({ keyId: issuerKey.keyId })
  assert((fromKms as unknown as { pub: string }).pub === issuerPublicJwk.pub, 'getPublicKey returns the same key')

  const issuer = await agent.dids.create({ method: 'jwk', options: { keyId: issuerKey.keyId } })
  const issuerDid = issuer.didState.did as string
  assert(issuer.didState.state === 'finished' && issuerDid.startsWith('did:jwk:'), 'did:jwk created for the ML-DSA key')
  console.log(`  did:jwk length ${issuerDid.length} chars`)

  const resolved = await agent.dids.resolve(issuerDid)
  const vmJwk = (resolved.didDocument?.verificationMethod?.[0] as unknown as { publicKeyJwk?: { kty?: string } })
    ?.publicKeyJwk
  assert(vmJwk?.kty === 'AKP', 'did:jwk resolves to a JsonWebKey2020 with an AKP key')

  const sdJwtVc = await agent.sdJwtVc.sign({
    issuer: { method: 'did', didUrl: `${issuerDid}#0` },
    holder: { method: 'did', didUrl: holderDidUrl },
    payload: { vct: 'https://example.com/vct/pilot', given_name: 'Alice', family_name: 'Doe' },
    disclosureFrame: { _sd: ['given_name', 'family_name'] },
  })
  const [headerPart, payloadPart, signaturePart] = sdJwtVc.compact.split('~')[0].split('.')
  const header = decodeJson(headerPart)
  assert(header.alg === alg, `issuer JWS header alg is ${alg}`)
  const signatureBytes = TypedArrayEncoder.fromBase64Url(signaturePart)
  console.log(`  signature ${signatureBytes.length} bytes, SD-JWT VC ${sdJwtVc.compact.length} chars`)

  const verified = await agent.sdJwtVc.verify({ compactSdJwtVc: sdJwtVc.compact })
  if (!verified.isValid) console.log('  verify error:', verified.error)
  assert(verified.isValid, 'Credo verifies the ML-DSA SD-JWT VC')

  // Independent check: verify the issuer JWS with node:crypto from the did:jwk key alone.
  const publicKey = createPublicKey({ key: { kty: 'AKP', alg, pub: issuerPublicJwk.pub } as never, format: 'jwk' })
  const signingInput = Buffer.from(`${headerPart}.${payloadPart}`)
  assert(nodeVerify(null, signingInput, publicKey, signatureBytes), 'node:crypto verifies the issuer JWS (RFC 9964)')

  const tamperedPayload = TypedArrayEncoder.toBase64Url(
    TypedArrayEncoder.fromUtf8String(JSON.stringify({ ...decodeJson(payloadPart), vct: 'https://evil.example/vct' })),
  )
  const tampered = sdJwtVc.compact.replace(payloadPart, tamperedPayload)
  const tamperedResult = await agent.sdJwtVc.verify({ compactSdJwtVc: tampered })
  assert(!tamperedResult.isValid, 'a tampered payload is rejected')

  if (alg === 'ML-DSA-65') {
    console.log('\n[3] ML-DSA-65: holder presentation with ES256 key binding')
    const presentation = await agent.sdJwtVc.present({
      sdJwtVc: sdJwtVc.compact,
      presentationFrame: { given_name: true },
      verifierMetadata: {
        audience: 'https://verifier.example',
        issuedAt: Math.floor(Date.now() / 1000),
        nonce: uuid(),
      },
    })
    const presented = await agent.sdJwtVc.verify({
      compactSdJwtVc: presentation,
      keyBinding: {
        audience: 'https://verifier.example',
        nonce: decodeJson(presentation.split('~').pop()!.split('.')[1]).nonce,
      },
      requiredClaimKeys: ['given_name'],
    })
    if (!presented.isValid) console.log('  verify error:', presented.error)
    assert(presented.isValid, 'presentation with ML-DSA issuer signature and ES256 KB-JWT verifies')
  }
  return issuerDid
}

async function main(): Promise<void> {
  assert(
    isNodeMlDsaAvailable(),
    `node ${process.versions.node} (OpenSSL ${process.versions.openssl}) can create ML-DSA keys`,
  )

  console.log('\n[0] preview flag off: ML-DSA is refused')
  delete process.env[PQC_PREVIEW_ENV]
  {
    const offAgent = createAgent()
    await offAgent.initialize()
    let refused = false
    try {
      await offAgent.kms.createKey({ type: { kty: 'AKP', alg: 'ML-DSA-65' }, backend: NODE_KMS_BACKEND })
    } catch (error) {
      refused = true
      console.log(`  refusal: ${(error as Error).message}`)
    }
    assert(refused, `createKey for ML-DSA on the Node backend is refused when ${PQC_PREVIEW_ENV} is unset`)
    let notRouted = false
    try {
      await offAgent.kms.createKey({ type: { kty: 'AKP', alg: 'ML-DSA-65' } })
    } catch {
      notRouted = true
    }
    assert(notRouted, 'with no backend given, no backend accepts an AKP key')
    await offAgent.shutdown()
  }
  process.env[PQC_PREVIEW_ENV] = 'true'

  console.log('\n[1] backend routing')
  const routed = selectKmsBackendForCreate({ kty: 'AKP', alg: 'ML-DSA-65' })
  assert(routed.backend === NODE_KMS_BACKEND, 'AKP keys are routed to the Node KMS')

  const agent = createAgent()
  await agent.initialize()

  try {
    const holderKey = await agent.kms.createKey({ type: { kty: 'EC', crv: 'P-256' } })
    const holder = await agent.dids.create({ method: 'jwk', options: { keyId: holderKey.keyId } })
    const holderDidUrl = `${holder.didState.did}#0`

    // One algorithm at a time, so the output stays readable.
    const issuerDids = await ALGORITHMS.reduce<Promise<Partial<Record<MlDsaAlgorithm, string>>>>(
      async (previous, alg) => ({ ...(await previous), [alg]: await checkAlgorithm(agent, alg, holderDidUrl) }),
      Promise.resolve({}),
    )
    const issuerDidForJwt = issuerDids['ML-DSA-65'] as string

    console.log('\n[4] import an externally generated AKP key')
    const { generateKeyPairSync } = await import('node:crypto')
    const external = generateKeyPairSync('ml-dsa-44').privateKey.export({
      format: 'jwk',
    }) as unknown as Kms.KmsJwkPrivate
    const imported = await agent.kms.importKey({ privateJwk: { ...external, kid: uuid() }, backend: NODE_KMS_BACKEND })
    const signature = await agent.kms.sign({
      keyId: imported.keyId,
      algorithm: 'ML-DSA-44',
      data: new Uint8Array([1, 2, 3]),
    })
    const check = await agent.kms.verify({
      key: { publicJwk: imported.publicJwk as Kms.KmsJwkPublicAsymmetric },
      algorithm: 'ML-DSA-44',
      data: new Uint8Array([1, 2, 3]),
      signature: signature.signature,
    })
    assert(check.verified, 'imported AKP key signs, and verify by public JWK picks the Node backend')

    let mismatchRejected = false
    try {
      await agent.kms.sign({ keyId: imported.keyId, algorithm: 'ML-DSA-65', data: new Uint8Array([1]) })
    } catch {
      mismatchRejected = true
    }
    assert(mismatchRejected, 'signing an ML-DSA-44 key with ML-DSA-65 is rejected')

    console.log('\n[5] did:key with an ML-DSA-44 Multikey')
    const keyDidKey = await agent.kms.createKey({ type: { kty: 'AKP', alg: 'ML-DSA-44' }, backend: NODE_KMS_BACKEND })
    const keyDid = await agent.dids.create({ method: 'key', options: { keyId: keyDidKey.keyId } })
    const didKey = keyDid.didState.did as string
    assert(
      keyDid.didState.state === 'finished' && didKey.startsWith('did:key:u'),
      'did:key uses a base64url (u) multibase',
    )
    console.log(`  did:key length ${didKey.length} chars`)
    const keyDoc = (await agent.dids.resolve(didKey)).didDocument
    const keyVm = keyDoc?.verificationMethod?.[0]
    assert(keyVm?.type === 'Multikey', 'did:key resolves to a Multikey verification method')
    assert(keyDoc?.assertionMethod?.length === 1, 'did:key has an assertionMethod')

    const keyDidSdJwt = await agent.sdJwtVc.sign({
      issuer: { method: 'did', didUrl: keyVm!.id },
      payload: { vct: 'https://example.com/vct/pilot', given_name: 'Alice' },
      disclosureFrame: { _sd: ['given_name'] },
    })
    assert(
      (await agent.sdJwtVc.verify({ compactSdJwtVc: keyDidSdJwt.compact })).isValid,
      'SD-JWT VC issued from did:key (ML-DSA-44) verifies',
    )

    console.log('\n[6] W3C VCDM 2.0 Data Integrity: mldsa44-jcs-2024')
    const unsigned = JsonTransformer.fromJSON(
      {
        '@context': ['https://www.w3.org/ns/credentials/v2'],
        type: ['VerifiableCredential'],
        issuer: didKey,
        validFrom: new Date().toISOString(),
        credentialSubject: { id: holder.didState.did, name: 'Alice' },
      },
      W3cV2Credential,
    )
    const diVc = await agent.w3cV2Credentials.signCredential({
      format: ClaimFormat.DiVc,
      credential: unsigned,
      verificationMethod: keyVm!.id,
      cryptosuite: 'mldsa44-jcs-2024',
    })
    const diJson = (diVc as unknown as { securedCredential: { proof: { cryptosuite: string; proofValue: string } } })
      .securedCredential
    assert(diJson.proof.cryptosuite === 'mldsa44-jcs-2024', 'proof cryptosuite is mldsa44-jcs-2024')
    assert(diJson.proof.proofValue.startsWith('u'), 'proofValue is base64url multibase')
    const diResult = await agent.w3cV2Credentials.verifyCredential({ credential: diVc })
    if (!diResult.isValid) console.log('  verify error:', JSON.stringify(diResult.error ?? diResult.validations))
    assert(diResult.isValid, 'Data Integrity credential verifies')
    const tamperedDi = structuredClone(diJson) as { credentialSubject: { name: string } }
    tamperedDi.credentialSubject.name = 'Mallory'
    const tamperedDiResult = await agent.w3cV2Credentials.verifyCredential({
      credential: W3cV2DataIntegrityVerifiableCredential.fromObject(tamperedDi as never),
    })
    assert(!tamperedDiResult.isValid, 'a tampered Data Integrity credential is rejected')

    console.log('\n[7] W3C VCDM 2.0 JWT (vc+jwt) with ML-DSA-65')
    const jwtVc = await agent.w3cV2Credentials.signCredential({
      format: ClaimFormat.JwtW3cVc,
      credential: JsonTransformer.fromJSON(
        { ...JsonTransformer.toJSON(unsigned), issuer: issuerDidForJwt },
        W3cV2Credential,
      ),
      verificationMethod: `${issuerDidForJwt}#0`,
      alg: 'ML-DSA-65',
    })
    assert(
      (await agent.w3cV2Credentials.verifyCredential({ credential: jwtVc })).isValid,
      'vc+jwt with ML-DSA-65 verifies',
    )

    console.log('\n[8] mdoc / X.509: ML-DSA is not supported (ISO 18013-5 allows ECDSA and EdDSA only)')
    let x509Refused = false
    try {
      await agent.x509.createCertificate({
        authorityKey: Kms.PublicJwk.fromUnknown(keyDidKey.publicJwk),
        issuer: { commonName: 'ML-DSA preview issuer' },
      })
    } catch (error) {
      x509Refused = true
      console.log(`  refusal: ${(error as Error).message.split('\n')[0]}`)
    }
    assert(x509Refused, 'an X.509 document signer certificate with an ML-DSA key is refused, so mdoc cannot be signed')

    console.log('\nAll ML-DSA Node KMS pilot checks passed')
  } finally {
    await agent.shutdown()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
