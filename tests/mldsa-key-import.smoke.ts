/**
 * PQC PREVIEW: importing existing ML-DSA keys through the encrypted (JWE) key import, the production import path.
 *
 *   bun run test:mldsa-key-import
 *
 * Calls the DidController endpoints like the studio does: `POST /dids/import/session`, encrypt the AKP private JWK to
 * the session, then `POST /dids/write` (did:key, did:web) or `POST /dids/web/import` (an externally hosted did:web
 * document with ML-DSA verification methods). Plaintext import stays disabled throughout.
 */
import 'reflect-metadata'
import { AskarModule } from '@credo-ts/askar'
import {
  Agent,
  ConsoleLogger,
  DidsModule,
  KeyDidRegistrar,
  KeyDidResolver,
  LogLevel,
  SdJwtVcModule,
  TypedArrayEncoder,
} from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { askar } from '@openwallet-foundation/askar-nodejs'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { container } from 'tsyringe'

process.env.PQC_PREVIEW_ENABLED = 'true'
delete process.env.ALLOW_PLAINTEXT_KEY_IMPORT

import { DidController } from '../src/controllers/did/DidController'
import { verifyMlDsa } from '../src/utils/kms/akp'
import { encryptKeyImportEnvelope } from '../src/utils/keyImport/jwe'
import { NodeKmsModule } from '../src/utils/kms/nodeKms'
import { assert, uuid } from './smokeTestHelpers'

type PrivateJwk = Record<string, unknown> & { kty: string; alg: string; pub: string; priv: string }

function mlDsaKey(alg: 'ml-dsa-44' | 'ml-dsa-65' | 'ml-dsa-87'): PrivateJwk {
  const { privateKey } = generateKeyPairSync(alg as never) as unknown as { privateKey: KeyObject }
  return privateKey.export({ format: 'jwk' }) as PrivateJwk
}

async function main(): Promise<void> {
  const agent = new Agent({
    config: { label: 'mldsa-import', logger: new ConsoleLogger(LogLevel.off) },
    dependencies: agentDependencies,
    modules: {
      askar: new AskarModule({
        askar,
        store: {
          id: `mldsa-imp-${uuid()}`,
          key: 'mldsa-imp',
          database: { type: 'sqlite', config: { inMemory: true } },
        },
      }),
      nodeKms: new NodeKmsModule(),
      sdJwtVc: new SdJwtVcModule(),
      dids: new DidsModule({ registrars: [new KeyDidRegistrar()], resolvers: [new KeyDidResolver()] }),
    },
  })
  await agent.initialize()
  container.registerInstance(Agent, agent)
  const controller = new DidController()
  const request = { agent } as never

  async function encryptTo(method: 'key' | 'web', privateJwk: PrivateJwk) {
    const session = await controller.createKeyImportSession(request, { method } as never)
    const jwe = encryptKeyImportEnvelope(
      session.publicKeyJwk,
      Buffer.from(JSON.stringify({ privateKeyJwk: privateJwk })),
      session.protectedHeader,
    )
    return { sessionId: session.sessionId, jwe }
  }

  async function signsWith(didUrl: string, publicKey: string) {
    const sdJwt = await agent.sdJwtVc.sign({
      issuer: { method: 'did', didUrl },
      payload: { vct: 'https://example.com/vct/pqc-import', given_name: 'Alice' },
    })
    const [h, p, s] = sdJwt.compact.split('~')[0].split('.')
    const header = JSON.parse(TypedArrayEncoder.toUtf8String(TypedArrayEncoder.fromBase64Url(h)))
    return verifyMlDsa(
      { kty: 'AKP', alg: header.alg, pub: publicKey } as never,
      Buffer.from(`${h}.${p}`),
      TypedArrayEncoder.fromBase64Url(s),
    )
  }

  try {
    console.log('\n[0] plaintext import is off')
    let plaintextRefused = false
    try {
      await controller.writeDid(request, { method: 'key', privateKeyJwk: mlDsaKey('ml-dsa-44') } as never)
    } catch {
      plaintextRefused = true
    }
    assert(plaintextRefused, 'a plaintext ML-DSA key import is refused (ALLOW_PLAINTEXT_KEY_IMPORT unset)')

    console.log('\n[1] encrypted import, did:key (ML-DSA-44)')
    const keyJwk = mlDsaKey('ml-dsa-44')
    const keyResult = (await controller.writeDid(request, {
      method: 'key',
      encryptedKey: await encryptTo('key', keyJwk),
    } as never)) as { did: string; didDocument: { verificationMethod: { id: string }[] } }
    assert(keyResult.did.startsWith('did:key:u'), 'did:key created from the encrypted ML-DSA key')
    assert(
      await signsWith(keyResult.didDocument.verificationMethod[0].id, keyJwk.pub),
      'the imported key signs (checked with node:crypto against the imported public key)',
    )

    console.log('\n[2] encrypted import, did:web (ML-DSA-65)')
    const webJwk = mlDsaKey('ml-dsa-65')
    const webResult = (await controller.writeDid(request, {
      method: 'web',
      domain: 'encrypted.pqc.example.com',
      encryptedKey: await encryptTo('web', webJwk),
    } as never)) as { did: string; didDocument: { verificationMethod: { publicKeyJwk: { pub: string } }[] } }
    assert(
      webResult.didDocument.verificationMethod[0].publicKeyJwk.pub === webJwk.pub,
      'did:web publishes the imported ML-DSA public key',
    )

    console.log('\n[3] POST /dids/web/import: externally hosted did:web document with an ML-DSA-87 key')
    const did = 'did:web:authority.pqc.example.com'
    const vmId = `${did}#pqc-signing-2026`
    const authorityJwk = mlDsaKey('ml-dsa-87')
    const didDocument = {
      '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/suites/jws-2020/v1'],
      id: did,
      verificationMethod: [
        {
          id: vmId,
          type: 'JsonWebKey2020',
          controller: did,
          publicKeyJwk: { kty: 'AKP', alg: 'ML-DSA-87', pub: authorityJwk.pub },
        },
      ],
      assertionMethod: [vmId],
      authentication: [vmId],
    }
    const session = await controller.createKeyImportSession(request, { method: 'web' } as never)
    const jwe = encryptKeyImportEnvelope(
      session.publicKeyJwk,
      Buffer.from(JSON.stringify({ privateKeyJwk: authorityJwk })),
      session.protectedHeader,
    )
    const imported = (await controller.importDidWeb(request, {
      did,
      didDocument,
      allowUnresolvedDocument: true,
      keys: [{ verificationMethodId: vmId, encryptedKey: { sessionId: session.sessionId, jwe } }],
    } as never)) as { did: string }
    assert(imported.did === did, 'the authority did:web document was imported')
    assert(
      await signsWith(vmId, authorityJwk.pub),
      "the imported key signs under the authority's verification method id",
    )

    console.log('\n[4] /dids/web/import rejects a key that does not match the ML-DSA verification method')
    const wrongSession = await controller.createKeyImportSession(request, { method: 'web' } as never)
    const wrongJwe = encryptKeyImportEnvelope(
      wrongSession.publicKeyJwk,
      Buffer.from(JSON.stringify({ privateKeyJwk: mlDsaKey('ml-dsa-87') })),
      wrongSession.protectedHeader,
    )
    let mismatch = ''
    try {
      await controller.importDidWeb(request, {
        did: 'did:web:other.pqc.example.com',
        didDocument: { ...didDocument, id: 'did:web:other.pqc.example.com' },
        allowUnresolvedDocument: true,
        keys: [{ verificationMethodId: vmId, encryptedKey: { sessionId: wrongSession.sessionId, jwe: wrongJwe } }],
      } as never)
    } catch (error) {
      mismatch = (error as Error).message
    }
    console.log(`  refusal: ${mismatch}`)
    assert(mismatch.length > 0, 'a mismatching ML-DSA key is refused')

    console.log('\nAll ML-DSA key import checks passed')
  } finally {
    await agent.shutdown()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
