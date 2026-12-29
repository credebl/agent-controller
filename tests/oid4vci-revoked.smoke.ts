/**
 * Smoke test: a credential revoked after it was offered is not issued over OID4VCI.
 *
 * Runs an in-process issuer (the real offer and revoke service, credential mapper and Credo endpoints), an in-process
 * Credo holder and an in-memory status list server.
 *
 *   bun run test:oid4vci-revoked
 */
import { createServer } from 'node:http'

import { AskarModule } from '@credo-ts/askar'
import {
  Agent,
  ConsoleLogger,
  DidKey,
  DidsApi,
  DidsModule,
  KeyDidRegistrar,
  KeyDidResolver,
  Kms,
  LogLevel,
  W3cCredentialsModule,
  W3cV2CredentialsModule,
} from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { OpenId4VcModule } from '@credo-ts/openid4vc'
import { askar } from '@openwallet-foundation/askar-nodejs'
import express from 'express'

import { issuanceSessionService } from '../src/controllers/openid4vc/issuance-sessions/issuance-sessions.service'
import { CustomDocumentLoader } from '../src/utils/customDocumentLoader'
import { getMixedCredentialRequestToCredentialMapper } from '../src/utils/oid4vc-agent'
import { assert, uuid } from './smokeTestHelpers'

const PORT = 4791
const ISSUER_ID = 'smoke-issuer'
const SD = 'Invoice-sd-jwt'
const LDP = 'Invoice-ldp'

/** Status list server: POST and PATCH store a list, GET returns it. `down` makes every request fail. */
const lists = new Map<string, { jwt?: string; vc?: unknown }>()
let down = false
const statusListServer = createServer((request, response) => {
  let body = ''
  request.on('data', (chunk) => (body += chunk))
  request.on('end', () => {
    const id = request.url?.split('/')[2]
    if (down) return response.writeHead(503).end()
    if (request.method === 'GET') {
      const list = lists.get(id ?? '')
      if (!list) return response.writeHead(404).end()
      return response.writeHead(200).end(list.jwt ?? JSON.stringify(list.vc))
    }
    const { id: newId, ...list } = JSON.parse(body)
    lists.set(id ?? newId, list)
    return response.writeHead(200).end('{}')
  })
})

/** The last answer of the credential endpoint. */
let lastResponse: { status: number; body: any } | undefined
const capturingFetch: typeof fetch = async (input: any, init?: any) => {
  const response = await fetch(input, init)
  if (String(typeof input === 'string' ? input : input.url).endsWith('/credential')) {
    lastResponse = { status: response.status, body: await response.clone().json() }
  }
  return response
}

const commonModules = (id: string) => ({
  askar: new AskarModule({
    askar,
    store: { id: `${id}-${uuid()}`, key: 'smoke', database: { type: 'sqlite', config: { inMemory: true } } },
  }),
  dids: new DidsModule({ registrars: [new KeyDidRegistrar()], resolvers: [new KeyDidResolver()] }),
  w3cCredentials: new W3cCredentialsModule({ documentLoader: CustomDocumentLoader }),
  w3cV2Credentials: new W3cV2CredentialsModule(),
})
const logger = new ConsoleLogger(process.env.DEBUG ? LogLevel.error : LogLevel.off)

const credentialBindingResolver = async ({ agentContext }: any) => {
  const key = await agentContext
    .resolve(Kms.KeyManagementApi)
    .createKeyForSignatureAlgorithm({ algorithm: 'EdDSA', backend: 'askar' })
  const { keyId } = Kms.PublicJwk.fromUnknown(key.publicJwk)
  const created = await agentContext.dependencyManager.resolve(DidsApi).create({ method: 'key', options: { keyId } })
  const did = created.didState.did as string
  return { method: 'did' as const, didUrls: [`${did}#${DidKey.fromDid(did).publicJwk.fingerprint}`] }
}

async function main(): Promise<void> {
  await new Promise<void>((resolve) => statusListServer.listen(0, '127.0.0.1', resolve))
  process.env.STATUS_LIST_SERVER_URL = `http://127.0.0.1:${(statusListServer.address() as { port: number }).port}`
  process.env.STATUS_LIST_API_KEY = 'smoke'
  process.env.STATUS_LIST_DEFAULT_SIZE = '1024'

  const app = express()
  const issuerAgent = new Agent({
    config: { allowInsecureHttpUrls: true, label: 'smoke-issuer', logger },
    dependencies: agentDependencies,
    modules: {
      ...commonModules('issuer'),
      openid4vc: new OpenId4VcModule({
        app,
        issuer: {
          baseUrl: `http://localhost:${PORT}/oid4vci`,
          app,
          dpopRequired: false,
          credentialRequestToCredentialMapper: (...args) => getMixedCredentialRequestToCredentialMapper()(...args),
        },
      }),
    },
  })
  const holderAgent = new Agent({
    config: { allowInsecureHttpUrls: true, label: 'smoke-holder', logger },
    dependencies: { ...agentDependencies, fetch: capturingFetch as any },
    modules: { ...commonModules('holder'), openid4vc: new OpenId4VcModule() },
  })
  await issuerAgent.initialize()
  await holderAgent.initialize()
  const server = app.listen(PORT)

  const created = await issuerAgent.dids.create({
    method: 'key',
    options: { createKey: { type: { kty: 'OKP', crv: 'Ed25519' } } },
  })
  const issuerDid = created.didState.did as string
  const common = {
    cryptographic_binding_methods_supported: ['did:key'],
    proof_types_supported: { jwt: { proof_signing_alg_values_supported: ['EdDSA'] } },
  }
  await issuerAgent.modules.openid4vc.issuer.createIssuer({
    issuerId: ISSUER_ID,
    credentialConfigurationsSupported: {
      [SD]: { ...common, format: 'dc+sd-jwt', vct: 'Invoice', scope: SD },
      [LDP]: {
        ...common,
        format: 'ldp_vc',
        scope: LDP,
        credential_definition: {
          '@context': ['https://www.w3.org/2018/credentials/v1'],
          type: ['VerifiableCredential', 'InvoiceCredential'],
        },
      },
    } as any,
  })

  const agentReq = { agent: issuerAgent, headers: {} } as any
  let nextIndex = 0
  const offer = async (...ids: string[]) => {
    const entries = ids.map((id) => ({ listId: id === SD ? 'token-list' : 'bitstring-list', index: nextIndex++ }))
    const { credentialOffer, issuanceSession } = await issuanceSessionService.createCredentialOffer(
      {
        publicIssuerId: ISSUER_ID,
        isRevocable: true,
        preAuthorizedCodeFlowConfig: {},
        credentials: ids.map((id, i) => ({
          credentialSupportedId: id,
          format: id === SD ? 'dc+sd-jwt' : 'ldp_vc',
          signerOptions: { method: 'did', did: issuerDid },
          statusListDetails: id === SD ? entries[i] : { ...entries[i], listSize: 131072 },
          payload:
            id === SD
              ? { invoiceNumber: 'INV-1' }
              : {
                  '@context': ['https://www.w3.org/2018/credentials/v1'],
                  type: ['VerifiableCredential', 'InvoiceCredential'],
                  issuanceDate: '2026-12-01T00:00:00.000Z',
                  credentialSubject: { full_name: 'INV-1' },
                },
        })),
      } as any,
      agentReq,
    )
    const holder = holderAgent.modules.openid4vc.holder
    const resolvedCredentialOffer = await holder.resolveCredentialOffer(credentialOffer)
    const token = await holder.requestToken({ resolvedCredentialOffer })
    return {
      revoke: (...positions: number[]) =>
        issuanceSessionService.revokeBySessionId(
          agentReq,
          issuanceSession.id,
          positions.length ? { entries: positions.map((p) => entries[p]) } : undefined,
        ),
      request: async (id: string) => {
        lastResponse = undefined
        await holder
          .requestCredentials({
            resolvedCredentialOffer,
            accessToken: token.accessToken,
            credentialConfigurationIds: [id],
            credentialBindingResolver,
          })
          .catch(() => undefined)
        const { state, errorMessage } = await issuerAgent.modules.openid4vc.issuer.getIssuanceSessionById(
          issuanceSession.id,
        )
        return {
          status: lastResponse?.status,
          error: lastResponse?.body.error,
          issued: Boolean(lastResponse?.body.credentials ?? lastResponse?.body.credential),
          state,
          errorMessage,
        }
      },
    }
  }
  const expect = (got: Record<string, unknown>, want: Record<string, unknown>, message: string) =>
    assert(
      Object.entries(want).every(([key, value]) => got[key] === value),
      `${message} ${JSON.stringify(got)}`,
    )
  const denied = { status: 400, error: 'credential_request_denied', issued: false }

  try {
    console.log('\n[not revoked]')
    const valid = await offer(SD, LDP)
    expect(await valid.request(SD), { issued: true, state: 'CredentialsPartiallyIssued' }, 'SD-JWT is issued')
    expect(await valid.request(LDP), { issued: true, state: 'Completed' }, 'JSON-LD is issued')

    for (const id of [SD, LDP]) {
      console.log(`\n[only credential revoked: ${id}]`)
      const single = await offer(id)
      await single.revoke()
      expect(await single.request(id), { ...denied, state: 'Error' }, 'refused, session closed')
    }

    console.log('\n[whole offer revoked]')
    const whole = await offer(SD, LDP)
    await whole.revoke()
    expect(await whole.request(SD), { ...denied, state: 'Error' }, 'refused, session closed')

    for (const [revoked, other] of [
      [0, 1],
      [1, 0],
    ]) {
      const ids = [SD, LDP]
      console.log(`\n[one of two revoked: ${ids[revoked]}]`)
      const partial = await offer(...ids)
      await partial.revoke(revoked)
      expect(
        await partial.request(ids[revoked]),
        { ...denied, state: 'CredentialRequestReceived', errorMessage: undefined },
        'refused, session open',
      )
      expect(await partial.request(ids[other]), { issued: true }, 'the other one is issued')
      expect(await partial.request(ids[revoked]), { ...denied, state: 'CredentialsPartiallyIssued' }, 'still refused')
    }

    console.log('\n[status list server down]')
    const outage = await offer(SD)
    down = true
    expect(
      await outage.request(SD),
      { status: 500, error: 'server_error', issued: false, state: 'CredentialRequestReceived' },
      'nothing issued, session open',
    )
    down = false
    expect(await outage.request(SD), { issued: true, state: 'Completed' }, 'issued once the list can be read')

    console.log('\nALL CASES PASSED')
  } finally {
    server.close()
    statusListServer.close()
    await issuerAgent.shutdown()
    await holderAgent.shutdown()
  }
  process.exit(0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
