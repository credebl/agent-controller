/**
 * PQC PREVIEW: ML-DSA keys in OpenBao Transit (OpenBao 2.7+), against a real OpenBao.
 *
 *   docker run -d --rm --name agent-controller-mldsa-openbao -p 127.0.0.1:8211:8200 openbao/openbao:2.7.2 \
 *     server -dev -dev-root-token-id=root-dev-token
 *   docker exec -e BAO_ADDR=http://127.0.0.1:8200 -e BAO_TOKEN=root-dev-token agent-controller-mldsa-openbao \
 *     bao secrets enable transit
 *   bun run test:mldsa-openbao
 *
 * The private key is generated in and never leaves Transit. The test checks backend routing, that the public key read
 * from Transit matches, that Transit signatures verify with node:crypto, an SD-JWT VC and a did:key issued from an
 * OpenBao ML-DSA key, and that with either opt-in off ML-DSA keys go to the Node KMS instead.
 */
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

process.env.PQC_PREVIEW_ENABLED = 'true'

import { verifyMlDsa } from '../src/utils/kms/akp'
import { NODE_KMS_BACKEND, selectKmsBackendForCreate } from '../src/utils/kms/backend'
import { NodeKmsModule } from '../src/utils/kms/nodeKms'
import { getOpenBaoConfigFromEnv, OPENBAO_KMS_BACKEND, OpenBaoKmsModule } from '../src/utils/kms/openBao'
import { assert, uuid } from './smokeTestHelpers'

const ADDRESS = process.env.MLDSA_OPENBAO_ADDRESS ?? 'http://127.0.0.1:8211'
const TOKEN = process.env.MLDSA_OPENBAO_TOKEN ?? 'root-dev-token'

async function transit(path: string, init?: RequestInit) {
  const response = await fetch(`${ADDRESS}/v1/transit/${path}`, {
    ...init,
    headers: { 'X-Vault-Token': TOKEN, 'Content-Type': 'application/json' },
  })
  return response.status === 204 ? undefined : ((await response.json()) as { data: Record<string, unknown> })
}

async function checkTransitAlgorithm(agent: Agent, alg: 'ML-DSA-44' | 'ML-DSA-65' | 'ML-DSA-87'): Promise<void> {
  const key = await agent.kms.createKey({ type: { kty: 'AKP', alg } as never, backend: OPENBAO_KMS_BACKEND })
  const publicJwk = key.publicJwk as unknown as { kty: string; alg: string; pub: string }
  assert(key.keyId.startsWith('ob_') && publicJwk.kty === 'AKP' && publicJwk.alg === alg, `${alg} key in OpenBao`)

  const transitKeys = await transit('keys?list=true', { method: 'LIST' })
  const names = (transitKeys?.data.keys as string[]) ?? []
  // Transit key names end with base64url(keyId), see OpenBaoKeyManagementService.keyName
  const suffix = TypedArrayEncoder.toBase64Url(TypedArrayEncoder.fromUtf8String(key.keyId))
  const transitName = names.find((name) => name.endsWith(suffix))
  assert(Boolean(transitName), 'the key exists in Transit')
  const transitKey = await transit(`keys/${transitName}`)
  assert(
    (transitKey?.data.type as string) === alg.toLowerCase().replace('ml-dsa', 'mldsa') &&
      transitKey?.data.exportable === false,
    `Transit key type is ${transitKey?.data.type} and not exportable`,
  )

  const data = TypedArrayEncoder.fromUtf8String(`pqc preview ${alg}`)
  const { signature } = await agent.kms.sign({ keyId: key.keyId, algorithm: alg as never, data })
  assert(verifyMlDsa(publicJwk as never, data, signature), `node:crypto verifies the Transit ${alg} signature`)
  const verified = await agent.kms.verify({
    key: { publicJwk: key.publicJwk },
    algorithm: alg as never,
    data,
    signature,
  })
  assert(verified.verified, 'Credo verifies it too')

  let mismatchRefused = false
  try {
    await agent.kms.sign({
      keyId: key.keyId,
      algorithm: (alg === 'ML-DSA-44' ? 'ML-DSA-65' : 'ML-DSA-44') as never,
      data,
    })
  } catch {
    mismatchRefused = true
  }
  assert(mismatchRefused, 'signing with a different ML-DSA parameter set is refused')
}

async function main(): Promise<void> {
  process.env.OPENBAO_ENABLED = 'true'
  process.env.OPENBAO_ADDRESS = ADDRESS
  process.env.OPENBAO_TOKEN = TOKEN
  process.env.OPENBAO_DEPLOYMENT_ID = `mldsa-${uuid().slice(0, 8)}`
  process.env.OPENBAO_MLDSA_ENABLED = 'true'

  const agent = new Agent({
    config: { label: 'mldsa-openbao', logger: new ConsoleLogger(LogLevel.off) },
    dependencies: agentDependencies,
    modules: {
      askar: new AskarModule({
        askar,
        store: { id: `mldsa-ob-${uuid()}`, key: 'mldsa-ob', database: { type: 'sqlite', config: { inMemory: true } } },
      }),
      nodeKms: new NodeKmsModule(),
      openBao: new OpenBaoKmsModule({ config: getOpenBaoConfigFromEnv() }),
      sdJwtVc: new SdJwtVcModule(),
      dids: new DidsModule({ registrars: [new KeyDidRegistrar()], resolvers: [new KeyDidResolver()] }),
    },
  })
  await agent.initialize()
  await agent.modules.openBao.assertHealthy()

  try {
    console.log('\n[1] routing: with OPENBAO_MLDSA_ENABLED and PQC_PREVIEW_ENABLED, ML-DSA keys go to OpenBao')
    assert(
      selectKmsBackendForCreate({ kty: 'AKP', alg: 'ML-DSA-65' } as never).name === OPENBAO_KMS_BACKEND,
      'selectKmsBackendForCreate picks OpenBao for ML-DSA-65',
    )

    console.log('\n[2] create ML-DSA keys in Transit, sign, verify')
    // One algorithm at a time, so the output stays readable.
    await (['ML-DSA-44', 'ML-DSA-65', 'ML-DSA-87'] as const).reduce(async (previous, alg) => {
      await previous
      await checkTransitAlgorithm(agent, alg)
    }, Promise.resolve())

    console.log('\n[3] did:key and SD-JWT VC from an OpenBao ML-DSA-65 key')
    const issuerKey = await agent.kms.createKey({
      type: { kty: 'AKP', alg: 'ML-DSA-65' } as never,
      backend: OPENBAO_KMS_BACKEND,
    })
    const did = await agent.dids.create({ method: 'key', options: { keyId: issuerKey.keyId } })
    const didKey = did.didState.did as string
    const vm = (await agent.dids.resolve(didKey)).didDocument?.verificationMethod?.[0]
    assert(Boolean(vm), 'did:key resolves')
    const sdJwt = await agent.sdJwtVc.sign({
      issuer: { method: 'did', didUrl: vm!.id },
      payload: { vct: 'https://example.com/vct/pqc-openbao', given_name: 'Alice' },
      disclosureFrame: { _sd: ['given_name'] },
    })
    const header = JSON.parse(
      TypedArrayEncoder.toUtf8String(TypedArrayEncoder.fromBase64Url(sdJwt.compact.split('.')[0])),
    )
    assert(header.alg === 'ML-DSA-65', 'SD-JWT VC header alg is ML-DSA-65')
    assert(
      (await agent.sdJwtVc.verify({ compactSdJwtVc: sdJwt.compact })).isValid,
      'SD-JWT VC signed by Transit verifies',
    )

    console.log('\n[4] key deletion removes the Transit key')
    assert(
      await agent.kms.deleteKey({ keyId: issuerKey.keyId, backend: OPENBAO_KMS_BACKEND }),
      'deleteKey reports the key deleted',
    )
    assert((await agent.kms.getPublicKey({ keyId: issuerKey.keyId }).catch(() => null)) === null, 'key is gone')

    console.log('\n[5] opt-ins off: ML-DSA keys fall back to the Node KMS')
    process.env.PQC_PREVIEW_ENABLED = 'false'
    assert(
      selectKmsBackendForCreate({ kty: 'AKP', alg: 'ML-DSA-65' } as never).name === NODE_KMS_BACKEND,
      'with the preview off, routing no longer picks OpenBao for ML-DSA',
    )
    let refused = false
    try {
      await agent.kms.createKey({ type: { kty: 'AKP', alg: 'ML-DSA-65' } as never, backend: OPENBAO_KMS_BACKEND })
    } catch {
      refused = true
    }
    assert(refused, 'with the preview off, OpenBao refuses to create an ML-DSA key')
    process.env.PQC_PREVIEW_ENABLED = 'true'

    console.log('\nAll ML-DSA OpenBao Transit preview checks passed')
  } finally {
    await agent.shutdown()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
