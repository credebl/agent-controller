/**
 * PQC PREVIEW: status lists of an ML-DSA issuer, against an in-memory status list server.
 *
 *   bun run test:mldsa-status-list
 *
 * Token Status List (`statuslist+jwt`, used for SD-JWT VC): created and revoked through `statusListService`, signed with
 * the issuer DID's ML-DSA key. W3C Bitstring Status List: its JSON-LD signature suites are Ed25519 only, so for an ML-DSA
 * issuer it must be refused with a clear error instead of being signed with the wrong algorithm.
 */
import { AskarModule } from '@credo-ts/askar'
import {
  Agent,
  ConsoleLogger,
  DidsModule,
  getPublicJwkFromVerificationMethod,
  KeyDidRegistrar,
  KeyDidResolver,
  LogLevel,
  TypedArrayEncoder,
} from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { askar } from '@openwallet-foundation/askar-nodejs'
import { getListFromStatusListJWT } from '@sd-jwt/jwt-status-list'
import express from 'express'
import { createServer } from 'node:http'

process.env.PQC_PREVIEW_ENABLED = 'true'

import { verifyMlDsa } from '../src/utils/kms/akp'
import { NODE_KMS_BACKEND, NodeKmsModule } from '../src/utils/kms/nodeKms'
import {
  checkAndCreateBitstringStatusList,
  checkAndCreateStatusList,
  revokeCredentialInStatusList,
} from '../src/utils/statusListService'
import { assert, uuid } from './smokeTestHelpers'

const PORT = Number(process.env.MLDSA_STATUS_PORT ?? 4792)

/** Just enough of the status list server: GET returns the JWT (or VC JSON), POST creates, PATCH replaces. */
function startStatusListServer() {
  const lists = new Map<string, { body: string; type: 'jwt' | 'vc'; version: number }>()
  const app = express()
  app.use(express.json({ limit: '5mb' }))
  app.get('/status-lists/:id', (req, res) => {
    const entry = lists.get(req.params.id)
    if (!entry) return res.status(404).send('not found')
    res.setHeader('etag', `"${entry.version}"`)
    return entry.type === 'jwt'
      ? res.type('application/statuslist+jwt').send(entry.body)
      : res.json(JSON.parse(entry.body))
  })
  app.post('/status-lists', (req, res) => {
    if (lists.has(req.body.id)) return res.status(409).send('exists')
    lists.set(
      req.body.id,
      req.body.jwt
        ? { body: req.body.jwt, type: 'jwt', version: 1 }
        : { body: JSON.stringify(req.body.vc), type: 'vc', version: 1 },
    )
    return res.status(201).send()
  })
  app.patch('/status-lists/:id', (req, res) => {
    const entry = lists.get(req.params.id)
    if (!entry) return res.status(404).send()
    if (req.headers['if-match'] && req.headers['if-match'] !== `"${entry.version}"`) return res.status(412).send()
    lists.set(req.params.id, {
      body: req.body.jwt ?? JSON.stringify(req.body.vc),
      type: entry.type,
      version: entry.version + 1,
    })
    return res.status(200).send()
  })
  const server = createServer(app)
  return new Promise<{ lists: typeof lists; close: () => void }>((resolve) =>
    server.listen(PORT, () => resolve({ lists, close: () => server.close() })),
  )
}

/** Resolves the `kid` DID URL and checks the JWS with node:crypto, independently of Credo's JWS code. */
async function verifyStatusListJwt(agent: Agent, jwt: string): Promise<boolean> {
  const [h, p, sig] = jwt.split('.')
  const header = JSON.parse(TypedArrayEncoder.toUtf8String(TypedArrayEncoder.fromBase64Url(h)))
  const didDocument = await agent.dids.resolveDidDocument(header.kid)
  const vm = didDocument.dereferenceKey(header.kid)
  const publicJwk = getPublicJwkFromVerificationMethod(vm).toJson() as never
  return verifyMlDsa(publicJwk, Buffer.from(`${h}.${p}`), TypedArrayEncoder.fromBase64Url(sig))
}

async function main(): Promise<void> {
  process.env.STATUS_LIST_SERVER_URL = `http://localhost:${PORT}`
  process.env.STATUS_LIST_API_KEY = 'smoke-test-key'
  const server = await startStatusListServer()

  const agent = new Agent({
    config: { label: 'mldsa-status', logger: new ConsoleLogger(LogLevel.off) },
    dependencies: agentDependencies,
    modules: {
      askar: new AskarModule({
        askar,
        store: { id: `mldsa-sl-${uuid()}`, key: 'mldsa-sl', database: { type: 'sqlite', config: { inMemory: true } } },
      }),
      nodeKms: new NodeKmsModule(),
      dids: new DidsModule({ registrars: [new KeyDidRegistrar()], resolvers: [new KeyDidResolver()] }),
    },
  })
  await agent.initialize()

  try {
    const key = await agent.kms.createKey({
      type: { kty: 'AKP', alg: 'ML-DSA-65' } as never,
      backend: NODE_KMS_BACKEND,
    })
    const issuerDid = (await agent.dids.create({ method: 'key', options: { keyId: key.keyId } })).didState.did as string

    console.log('\n[1] Token Status List: created and signed with ML-DSA-65')
    const listId = `pqc-${uuid()}`
    await checkAndCreateStatusList(agent as never, listId, issuerDid, 1024)
    const created = server.lists.get(listId)?.body ?? ''
    const header = JSON.parse(TypedArrayEncoder.toUtf8String(TypedArrayEncoder.fromBase64Url(created.split('.')[0])))
    assert(header.alg === 'ML-DSA-65' && header.typ === 'statuslist+jwt', `status list JWT alg is ${header.alg}`)
    assert(
      await verifyStatusListJwt(agent, created),
      'node:crypto verifies the status list JWT against the did:key key',
    )

    console.log('\n[2] revoke index 7: list re-signed with ML-DSA-65, bit set')
    await revokeCredentialInStatusList(agent as never, listId, 7, issuerDid)
    const revoked = server.lists.get(listId)?.body ?? ''
    assert(revoked !== created, 'the list was replaced')
    assert(await verifyStatusListJwt(agent, revoked), 'the new list JWT verifies')
    const list = getListFromStatusListJWT(revoked)
    assert(list.getStatus(7) === 1 && list.getStatus(6) === 0, 'index 7 is revoked, index 6 is not')

    console.log('\n[3] W3C Bitstring Status List: refused for an ML-DSA issuer')
    let refusal = ''
    try {
      await checkAndCreateBitstringStatusList(agent as never, `pqc-bs-${uuid()}`, issuerDid)
    } catch (error) {
      refusal = (error as Error).message
    }
    console.log(`  refusal: ${refusal}`)
    assert(
      /Bitstring Status Lists cannot be signed with an ML-DSA key/.test(refusal),
      'a Bitstring Status List for an ML-DSA issuer is refused with a clear error',
    )

    console.log('\nAll ML-DSA status list checks passed')
  } finally {
    server.close()
    await agent.shutdown()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
