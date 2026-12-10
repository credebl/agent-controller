/**
 * PQC PREVIEW: interoperability of the agent's ML-DSA output with an independent implementation.
 *
 *   bun run test:mldsa-interop
 *
 * `@noble/post-quantum` is a pure JavaScript ML-DSA implementation that shares no code with OpenSSL (used by the Node
 * KMS) or Credo. Everything the agent produces is checked here without Credo: did:key is decoded by hand (multibase,
 * multicodec), SD-JWT disclosures are hashed by hand, the Data Integrity proof is recomputed with JCS. In the other
 * direction, credentials signed by noble are verified by the agent. This stands in for an external wallet / verifier
 * until one with ML-DSA support is available.
 */
import { AskarModule } from '@credo-ts/askar'
import {
  Agent,
  ClaimFormat,
  ConsoleLogger,
  DidsModule,
  JsonTransformer,
  JwkDidRegistrar,
  JwkDidResolver,
  KeyDidRegistrar,
  KeyDidResolver,
  LogLevel,
  SdJwtVcModule,
  W3cV2Credential,
  W3cV2DataIntegrityVerifiableCredential,
} from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { askar } from '@openwallet-foundation/askar-nodejs'
import { canonicalize } from 'json-canonicalize'
import { createHash, randomBytes } from 'node:crypto'

process.env.PQC_PREVIEW_ENABLED = 'true'

import { mlDsaPrivateJwkFromSeed } from '../src/utils/kms/akp'
import { NODE_KMS_BACKEND, NodeKmsModule } from '../src/utils/kms/nodeKms'
import { assert, uuid } from './smokeTestHelpers'

type Noble = {
  keygen(seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array }
  sign(msg: Uint8Array, secretKey: Uint8Array): Uint8Array
  verify(sig: Uint8Array, msg: Uint8Array, publicKey: Uint8Array): boolean
}

const b64u = (bytes: Uint8Array | string) => Buffer.from(bytes).toString('base64url')
const fromB64u = (value: string) => new Uint8Array(Buffer.from(value, 'base64url'))
const json = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest()

/** Multicodec varints of the draft ML-DSA public key codes 0x1210 / 0x1211 / 0x1212. */
const ML_DSA_MULTICODEC: Record<string, string> = { '9024': 'ML-DSA-44', '9124': 'ML-DSA-65', '9224': 'ML-DSA-87' }

/** Decodes an ML-DSA did:key by hand: `u` base64url multibase, 2 byte multicodec varint, raw public key. */
function publicKeyFromDidKey(did: string): { alg: string; publicKey: Uint8Array } {
  const id = did.replace(/^did:key:/, '').split('#')[0]
  if (!id.startsWith('u')) throw new Error('expected a base64url multibase did:key')
  const bytes = fromB64u(id.slice(1))
  const alg = ML_DSA_MULTICODEC[Buffer.from(bytes.subarray(0, 2)).toString('hex')]
  if (!alg) throw new Error(`unknown multicodec ${Buffer.from(bytes.subarray(0, 2)).toString('hex')}`)
  return { alg, publicKey: bytes.subarray(2) }
}

async function main(): Promise<void> {
  const { ml_dsa44, ml_dsa65, ml_dsa87 } = (await import('@noble/post-quantum/ml-dsa.js')) as unknown as Record<
    string,
    Noble
  >
  const noble: Record<string, Noble> = { 'ML-DSA-44': ml_dsa44, 'ML-DSA-65': ml_dsa65, 'ML-DSA-87': ml_dsa87 }

  const agent = new Agent({
    config: { label: 'mldsa-interop', logger: new ConsoleLogger(LogLevel.off) },
    dependencies: agentDependencies,
    modules: {
      askar: new AskarModule({
        askar,
        store: { id: `mldsa-io-${uuid()}`, key: 'mldsa-io', database: { type: 'sqlite', config: { inMemory: true } } },
      }),
      nodeKms: new NodeKmsModule(),
      sdJwtVc: new SdJwtVcModule(),
      dids: new DidsModule({
        registrars: [new KeyDidRegistrar(), new JwkDidRegistrar()],
        resolvers: [new KeyDidResolver(), new JwkDidResolver()],
      }),
    },
  })
  await agent.initialize()

  try {
    console.log('\n[1] key generation from a seed: node:crypto (OpenSSL) and noble derive the same key pair')
    for (const alg of ['ML-DSA-44', 'ML-DSA-65', 'ML-DSA-87'] as const) {
      const seed = randomBytes(32)
      const fromNode = mlDsaPrivateJwkFromSeed(alg, seed)
      assert(b64u(noble[alg].keygen(seed).publicKey) === fromNode.pub, `${alg}: identical public keys from one seed`)
    }

    console.log('\n[2] agent -> noble: SD-JWT VC from an ML-DSA-65 did:key issuer, ML-DSA-44 holder key binding')
    const issuerKey = await agent.kms.createKey({
      type: { kty: 'AKP', alg: 'ML-DSA-65' } as never,
      backend: NODE_KMS_BACKEND,
    })
    const issuerDid = (await agent.dids.create({ method: 'key', options: { keyId: issuerKey.keyId } })).didState
      .did as string
    const issuerVm = (await agent.dids.resolveDidDocument(issuerDid)).verificationMethod![0].id
    const holderKey = await agent.kms.createKey({
      type: { kty: 'AKP', alg: 'ML-DSA-44' } as never,
      backend: NODE_KMS_BACKEND,
    })
    const holderDid = (await agent.dids.create({ method: 'jwk', options: { keyId: holderKey.keyId } })).didState
      .did as string

    const issued = await agent.sdJwtVc.sign({
      issuer: { method: 'did', didUrl: issuerVm },
      holder: { method: 'did', didUrl: `${holderDid}#0` },
      payload: { vct: 'https://example.com/vct/pqc-interop', given_name: 'Alice', family_name: 'Example' },
      disclosureFrame: { _sd: ['given_name', 'family_name'] },
    })
    const presentation = await agent.sdJwtVc.present({
      sdJwtVc: issued.compact,
      presentationFrame: { given_name: true },
      verifierMetadata: {
        audience: 'https://verifier.example.com',
        issuedAt: Math.floor(Date.now() / 1000),
        nonce: 'n-0S6_WzA2Mj',
      },
    })

    const parts = presentation.split('~')
    const [h, p, s] = parts[0].split('.')
    const header = json(h)
    const payload = json(p)
    console.log(
      `  issuer header kid: ${String(header.kid).slice(0, 40)}..., iss: ${String(payload.iss).slice(0, 30)}...`,
    )
    const { alg: didAlg, publicKey } = publicKeyFromDidKey(
      header.kid.startsWith('#') ? `${payload.iss}${header.kid}` : header.kid,
    )
    assert(header.alg === 'ML-DSA-65' && didAlg === 'ML-DSA-65', 'header alg and the did:key multicodec agree')
    assert(
      noble[header.alg].verify(fromB64u(s), Buffer.from(`${h}.${p}`), publicKey),
      'noble verifies the issuer signature',
    )

    const disclosures = parts.slice(1, -1)
    assert(disclosures.length === 1, 'only the selected claim is disclosed')
    const disclosure = json(disclosures[0])
    assert(payload._sd.includes(b64u(sha256(disclosures[0]))), `disclosure '${disclosure[1]}' digest is in _sd`)

    const kbJwt = parts[parts.length - 1]
    const [kh, kp, ks] = kbJwt.split('.')
    const holderJwk = json(payload.cnf.kid.replace(/^did:jwk:/, '').split('#')[0])
    assert(json(kh).alg === 'ML-DSA-44', 'KB-JWT alg is ML-DSA-44')
    assert(
      noble['ML-DSA-44'].verify(fromB64u(ks), Buffer.from(`${kh}.${kp}`), fromB64u(holderJwk.pub)),
      'noble verifies the KB-JWT',
    )
    const sdHash = b64u(sha256(`${parts.slice(0, -1).join('~')}~`))
    assert(json(kp).sd_hash === sdHash, 'KB-JWT sd_hash matches the presented SD-JWT')

    console.log('\n[3] agent -> noble: Data Integrity mldsa44-jcs-2024 proof recomputed with JCS')
    const diKey = await agent.kms.createKey({
      type: { kty: 'AKP', alg: 'ML-DSA-44' } as never,
      backend: NODE_KMS_BACKEND,
    })
    const diDid = (await agent.dids.create({ method: 'key', options: { keyId: diKey.keyId } })).didState.did as string
    const diVm = (await agent.dids.resolveDidDocument(diDid)).verificationMethod![0].id
    const diVc = await agent.w3cV2Credentials.signCredential({
      format: ClaimFormat.DiVc,
      credential: JsonTransformer.fromJSON(
        {
          '@context': ['https://www.w3.org/ns/credentials/v2'],
          type: ['VerifiableCredential'],
          issuer: diDid,
          validFrom: '2026-12-09T00:00:00Z',
          credentialSubject: { id: holderDid, name: 'Alice' },
        },
        W3cV2Credential,
      ),
      verificationMethod: diVm,
      cryptosuite: 'mldsa44-jcs-2024',
    })
    const secured = (diVc as unknown as { securedCredential: Record<string, unknown> }).securedCredential
    const { proof, ...document } = secured as { proof: Record<string, unknown> }
    const { proofValue, ...proofConfig } = proof as { proofValue: string }
    const hashData = Buffer.concat([sha256(canonicalize(proofConfig)), sha256(canonicalize(document))])
    const diPublicKey = publicKeyFromDidKey(proofConfig.verificationMethod as string).publicKey
    assert(proofValue.startsWith('u'), 'proofValue is base64url multibase')
    assert(
      noble['ML-DSA-44'].verify(fromB64u(proofValue.slice(1)), hashData, diPublicKey),
      'noble verifies the Data Integrity proof',
    )

    console.log(
      '\n[4] noble -> agent: the agent verifies an SD-JWT VC signed by noble with an ML-DSA-87 did:jwk issuer',
    )
    const nobleKey = ml_dsa87.keygen(randomBytes(32))
    const nobleDid = `did:jwk:${b64u(JSON.stringify({ kty: 'AKP', alg: 'ML-DSA-87', pub: b64u(nobleKey.publicKey) }))}`
    const salt = b64u(randomBytes(16))
    const nobleDisclosure = b64u(JSON.stringify([salt, 'given_name', 'Bob']))
    const nh = b64u(JSON.stringify({ alg: 'ML-DSA-87', typ: 'dc+sd-jwt', kid: `${nobleDid}#0` }))
    const np = b64u(
      JSON.stringify({
        iss: nobleDid,
        iat: Math.floor(Date.now() / 1000),
        vct: 'https://example.com/vct/pqc-interop',
        _sd_alg: 'sha-256',
        _sd: [b64u(sha256(nobleDisclosure))],
      }),
    )
    const ns = b64u(ml_dsa87.sign(Buffer.from(`${nh}.${np}`), nobleKey.secretKey))
    const nobleSdJwt = `${nh}.${np}.${ns}~${nobleDisclosure}~`
    const verified = await agent.sdJwtVc.verify({ compactSdJwtVc: nobleSdJwt })
    assert(verified.isValid, 'the agent verifies the noble-signed SD-JWT VC')
    assert(
      (verified.sdJwtVc?.prettyClaims as { given_name?: string })?.given_name === 'Bob',
      'the disclosed claim is read',
    )
    const otherSignature = b64u(ml_dsa87.sign(Buffer.from(`${nh}.${np}x`), nobleKey.secretKey))
    const tampered = `${nh}.${np}.${otherSignature}~${nobleDisclosure}~`
    assert(
      !(await agent.sdJwtVc.verify({ compactSdJwtVc: tampered })).isValid,
      'a signature over other bytes is rejected',
    )

    console.log('\n[5] noble -> agent: the agent verifies a Data Integrity proof made by noble')
    const nobleDiKey = ml_dsa44.keygen(randomBytes(32))
    const nobleDiDid = `did:key:u${b64u(Buffer.concat([Buffer.from('9024', 'hex'), nobleDiKey.publicKey]))}`
    const nobleVm = `${nobleDiDid}#${nobleDiDid.replace('did:key:', '')}`
    const nobleDocument = {
      '@context': ['https://www.w3.org/ns/credentials/v2'],
      type: ['VerifiableCredential'],
      issuer: nobleDiDid,
      validFrom: '2026-12-09T00:00:00Z',
      credentialSubject: { name: 'Bob' },
    }
    const nobleProofConfig = {
      '@context': nobleDocument['@context'],
      type: 'DataIntegrityProof',
      cryptosuite: 'mldsa44-jcs-2024',
      created: '2026-12-09T00:00:00Z',
      verificationMethod: nobleVm,
      proofPurpose: 'assertionMethod',
    }
    const nobleHash = Buffer.concat([sha256(canonicalize(nobleProofConfig)), sha256(canonicalize(nobleDocument))])
    const nobleProof = { ...nobleProofConfig, proofValue: `u${b64u(ml_dsa44.sign(nobleHash, nobleDiKey.secretKey))}` }
    const diResult = await agent.w3cV2Credentials.verifyCredential({
      credential: W3cV2DataIntegrityVerifiableCredential.fromObject({ ...nobleDocument, proof: nobleProof } as never),
    })
    if (!diResult.isValid) console.log('  verify:', JSON.stringify((diResult as { error?: unknown }).error ?? diResult))
    assert(
      diResult.isValid,
      'the agent verifies the noble-made mldsa44-jcs-2024 proof (and resolves the hand-built did:key)',
    )

    console.log('\nAll ML-DSA interoperability checks passed')
  } finally {
    await agent.shutdown()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
