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
  JwkDidRegistrar,
  JwkDidResolver,
  Kms,
  LogLevel,
  TypedArrayEncoder,
} from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { askar } from '@openwallet-foundation/askar-nodejs'
import { createPublicKey, verify as nodeVerify } from 'node:crypto'

import { selectKmsBackendForCreate } from '../src/utils/kms/backend'
import { isNodeMlDsaAvailable, type MlDsaAlgorithm } from '../src/utils/kms/mlDsaNodeKms'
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
      dids: new DidsModule({ registrars: [new JwkDidRegistrar()], resolvers: [new JwkDidResolver()] }),
    },
  })
}

function decodeJson(part: string) {
  return JSON.parse(TypedArrayEncoder.toUtf8String(TypedArrayEncoder.fromBase64Url(part)))
}

async function main(): Promise<void> {
  assert(
    isNodeMlDsaAvailable(),
    `node ${process.versions.node} (OpenSSL ${process.versions.openssl}) can create ML-DSA keys`,
  )

  console.log('\n[1] backend routing')
  const routed = selectKmsBackendForCreate({ kty: 'AKP', alg: 'ML-DSA-65' })
  assert(routed.backend === NODE_KMS_BACKEND, 'AKP keys are routed to the Node KMS')

  const agent = createAgent()
  await agent.initialize()

  try {
    const holderKey = await agent.kms.createKey({ type: { kty: 'EC', crv: 'P-256' } })
    const holder = await agent.dids.create({ method: 'jwk', options: { keyId: holderKey.keyId } })
    const holderDidUrl = `${holder.didState.did}#0`

    for (const alg of ALGORITHMS) {
      console.log(`\n[2] ${alg}: key, did:jwk, SD-JWT VC`)
      const issuerKey = await agent.kms.createKey({ type: { kty: 'AKP', alg }, backend: NODE_KMS_BACKEND })
      const issuerPublicJwk = issuerKey.publicJwk as unknown as { kty: string; alg: string; pub: string }
      assert(issuerPublicJwk.kty === 'AKP' && issuerPublicJwk.alg === alg, `Node KMS created an AKP ${alg} key`)

      const fromKms = await agent.kms.getPublicKey({ keyId: issuerKey.keyId })
      assert((fromKms as unknown as { pub: string }).pub === issuerPublicJwk.pub, 'getPublicKey returns the same key')

      const issuer = await agent.dids.create({ method: 'jwk', options: { keyId: issuerKey.keyId } })
      const issuerDid = issuer.didState.did as string
      assert(
        issuer.didState.state === 'finished' && issuerDid.startsWith('did:jwk:'),
        'did:jwk created for the ML-DSA key',
      )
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
      assert(
        nodeVerify(null, signingInput, publicKey, signatureBytes),
        'node:crypto verifies the issuer JWS (RFC 9964)',
      )

      const tamperedPayload = TypedArrayEncoder.toBase64Url(
        TypedArrayEncoder.fromUtf8String(
          JSON.stringify({ ...decodeJson(payloadPart), vct: 'https://evil.example/vct' }),
        ),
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
    }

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

    console.log('\nAll ML-DSA Node KMS pilot checks passed')
  } finally {
    await agent.shutdown()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
