/**
 * Smoke test: JWT credentials of both data models (VCDM 1.1 `jwt_vc`, VCDM 2.0 `vc+jwt`) over OID4VP, selected with
 * the DCQL format `jwt_vc_json`. Covers the patched `@credo-ts/core` DcqlService (matching, presenting, checking the
 * presentation against the query), the patched `@credo-ts/openid4vc` verifier and the agent's Bitstring status hook.
 *
 *   bun run test:oid4vp-jwt
 *
 * One in-process agent is issuer, wallet and verifier. The issuers are `did:web` DIDs with an
 * Ed25519VerificationKey2018 and a JsonWebKey2020 key, resolved from memory.
 */
import type { AgentContext, DidResolver, JsonObject } from '@credo-ts/core'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { AskarModule } from '@credo-ts/askar'
import {
  Agent,
  ClaimFormat,
  ConsoleLogger,
  DcqlService,
  DidDocument,
  DidsModule,
  JsonTransformer,
  KeyDidRegistrar,
  KeyDidResolver,
  Kms,
  LogLevel,
  SdJwtVcRecord,
  W3cCredential,
  W3cCredentialRecord,
  W3cCredentialsModule,
  W3cV2Credential,
  W3cV2CredentialRecord,
  W3cV2CredentialService,
  W3cV2CredentialsModule,
  W3cV2EnvelopedVerifiableCredential,
  W3cV2Presentation,
} from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { OpenId4VcModule, OpenId4VpVerifierService } from '@credo-ts/openid4vc'
import { askar } from '@openwallet-foundation/askar-nodejs'
import express from 'express'

import { createEmptyBitstring, encodeBitstring, setBit } from '../src/utils/bitstring'
import { CustomDocumentLoader } from '../src/utils/customDocumentLoader'
import { verifyW3cPresentationStatus } from '../src/utils/w3cPresentationStatus'
import { signV2Credential } from '../src/vc-jsonld/signV2Credential'
import { assert, uuid } from './smokeTestHelpers'

const V1 = 'https://www.w3.org/2018/credentials/v1'
const V2 = 'https://www.w3.org/ns/credentials/v2'
const SUITES = 'https://w3id.org/security/suites'
const VERIFIER_ID = 'smoke-verifier'
const NONCE = 'the-nonce-of-the-request'
const AUDIENCE = 'decentralized_identifier:did:example:verifier'
const STATUS_INDEX = 7

const didDocuments = new Map<string, DidDocument>()
const statusLists = new Map<string, JsonObject>()

const memoryDidWebResolver: DidResolver = {
  supportedMethods: ['web'],
  allowsCaching: false,
  allowsLocalDidRecord: true,
  resolve: (_agentContext, did) =>
    Promise.resolve({
      didDocument: didDocuments.get(did) ?? null,
      didDocumentMetadata: {},
      didResolutionMetadata: didDocuments.has(did) ? {} : { error: 'notFound' },
    }),
}

function createAgent(app: express.Express, baseUrl: string) {
  return new Agent({
    config: {
      allowInsecureHttpUrls: true,
      logger: new ConsoleLogger(process.env.DEBUG ? LogLevel.warn : LogLevel.off),
    },
    dependencies: agentDependencies,
    modules: {
      askar: new AskarModule({
        askar,
        store: { id: `oid4vp-${uuid()}`, key: 'smoke', database: { type: 'sqlite', config: { inMemory: true } } },
      }),
      dids: new DidsModule({
        registrars: [new KeyDidRegistrar()],
        resolvers: [new KeyDidResolver(), memoryDidWebResolver],
      }),
      w3cCredentials: new W3cCredentialsModule({ documentLoader: CustomDocumentLoader }),
      w3cV2Credentials: new W3cV2CredentialsModule(),
      openid4vc: new OpenId4VcModule({
        app,
        verifier: { baseUrl: `${baseUrl}/oid4vp`, verifyW3cCredentialStatus: verifyW3cPresentationStatus },
      }),
    },
  })
}

type SmokeAgent = ReturnType<typeof createAgent>
type Issuer = { did: string; verificationMethod: string }

async function createIssuer(agent: SmokeAgent, type: 'Ed25519VerificationKey2018' | 'JsonWebKey2020'): Promise<Issuer> {
  const key = await agent.kms.createKey({ type: { kty: 'OKP', crv: 'Ed25519' } })
  const did = `did:web:${type.toLowerCase()}.example`
  const verificationMethod = `${did}#key-1`
  const jwk = Kms.PublicJwk.fromPublicJwk(key.publicJwk as any)
  const publicKey =
    type === 'JsonWebKey2020'
      ? { publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: (key.publicJwk as { x: string }).x } }
      : { publicKeyBase58: base58((jwk.publicKey as { publicKey: Uint8Array }).publicKey) }
  const didDocument = JsonTransformer.fromJSON(
    {
      '@context': [
        'https://www.w3.org/ns/did/v1',
        type === 'JsonWebKey2020' ? `${SUITES}/jws-2020/v1` : `${SUITES}/ed25519-2018/v1`,
      ],
      id: did,
      verificationMethod: [{ id: verificationMethod, type, controller: did, ...publicKey }],
      assertionMethod: [verificationMethod],
      authentication: [verificationMethod],
    },
    DidDocument,
  )
  didDocuments.set(did, didDocument)
  await agent.dids.import({ did, didDocument, keys: [{ didDocumentRelativeKeyId: '#key-1', kmsKeyId: key.keyId }] })
  return { did, verificationMethod }
}

function base58(bytes: Uint8Array): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
  let value = BigInt(`0x${Buffer.from(bytes).toString('hex')}`)
  let encoded = ''
  while (value > 0n) {
    encoded = alphabet[Number(value % 58n)] + encoded
    value /= 58n
  }
  return encoded
}

async function createHolder(agent: SmokeAgent): Promise<string> {
  const { didState } = await agent.dids.create({
    method: 'key',
    options: { createKey: { type: { kty: 'OKP', crv: 'Ed25519' } } },
  })
  return didState.did as string
}

interface CredentialOptions {
  model: 'v1.1' | 'v2.0'
  issuer: Issuer
  holder: string
  type: string
  statusList?: string
}

function credentialJson(options: CredentialOptions) {
  const v2 = options.model === 'v2.0'
  return {
    '@context': [v2 ? V2 : V1],
    type: ['VerifiableCredential', options.type],
    issuer: options.issuer.did,
    ...(v2 ? { validFrom: '2025-01-01T00:00:00Z' } : { issuanceDate: '2025-01-01T00:00:00Z' }),
    credentialSubject: { id: options.holder, name: 'Alice' },
    ...(options.statusList
      ? {
          credentialStatus: {
            id: `${options.statusList}#${STATUS_INDEX}`,
            type: 'BitstringStatusListEntry',
            statusPurpose: 'revocation',
            statusListIndex: String(STATUS_INDEX),
            statusListCredential: options.statusList,
          },
        }
      : {}),
  }
}

/** Issues a JWT credential and stores it in the wallet. */
async function issue(agent: SmokeAgent, options: CredentialOptions) {
  const json = credentialJson(options)
  const signing = { alg: 'EdDSA' as const, verificationMethod: options.issuer.verificationMethod }
  if (options.model === 'v2.0') {
    const credential = await agent.w3cV2Credentials.signCredential({
      ...signing,
      format: ClaimFormat.JwtW3cVc,
      credential: JsonTransformer.fromJSON(json, W3cV2Credential),
    })
    return agent.w3cV2Credentials.store({ record: W3cV2CredentialRecord.fromCredential(credential) })
  }
  const credential = await agent.w3cCredentials.signCredential({
    ...signing,
    format: ClaimFormat.JwtVc,
    credential: JsonTransformer.fromJSON(json, W3cCredential),
  })
  return agent.w3cCredentials.store({ record: W3cCredentialRecord.fromCredential(credential) })
}

async function publishStatusList(agent: SmokeAgent, issuer: Issuer, url: string, revoked: boolean): Promise<void> {
  const bits = createEmptyBitstring()
  setBit(bits, STATUS_INDEX, revoked)
  const signed = await signV2Credential(agent.context, {
    credential: {
      '@context': [V2],
      id: url,
      type: ['VerifiableCredential', 'BitstringStatusListCredential'],
      issuer: issuer.did,
      validFrom: '2025-01-01T00:00:00Z',
      credentialSubject: {
        id: `${url}#list`,
        type: 'BitstringStatusList',
        statusPurpose: 'revocation',
        encodedList: encodeBitstring(bits),
      },
    },
    verificationMethod: issuer.verificationMethod,
  })
  statusLists.set(new URL(url).pathname, signed as JsonObject)
}

function query(type: string, claims?: unknown[]): any {
  return {
    credentials: [
      {
        id: 'badge',
        format: 'jwt_vc_json',
        meta: { type_values: [['VerifiableCredential', type]] },
        ...(claims ? { claims } : {}),
      },
    ],
  }
}

/** The whole flow over HTTP: request, automatic selection, presentation, verification, stored response. */
async function presentOverHttp(agent: SmokeAgent, requestSigner: string, dcqlQuery: any) {
  const { verifier, holder } = agent.modules.openid4vc as any
  const { authorizationRequest, verificationSession } = await verifier.createAuthorizationRequest({
    verifierId: VERIFIER_ID,
    version: 'v1',
    responseMode: 'direct_post',
    requestSigner: { method: 'did', didUrl: requestSigner },
    dcql: { query: dcqlQuery },
  })
  const resolved = await holder.resolveOpenId4VpAuthorizationRequest(authorizationRequest)
  const credentials = holder.selectCredentialsForDcqlRequest(resolved.dcql.queryResult)
  await holder.acceptOpenId4VpAuthorizationRequest({
    authorizationRequestPayload: resolved.authorizationRequestPayload,
    dcql: { credentials },
  })
  const session = await verifier.getVerificationSessionById(verificationSession.id)
  return {
    selected: credentials.badge[0].credentialRecord.id as string,
    state: session.state as string,
    error: session.errorMessage as string | undefined,
    response:
      session.state === 'ResponseVerified' ? await verifier.getVerifiedAuthorizationResponse(session.id) : undefined,
  }
}

/** What the verifier decides about one vp_token entry. */
async function verify(
  agentContext: AgentContext,
  presentation: string,
  { nonce = NONCE, audience = AUDIENCE }: { nonce?: string; audience?: string } = {},
) {
  const service = agentContext.dependencyManager.resolve(OpenId4VpVerifierService) as any
  return service.verifyPresentation(agentContext, {
    presentation,
    format: ClaimFormat.JwtVp,
    nonce,
    audience,
    verificationSession: { id: 'smoke-session' },
  }) as Promise<{ verified: boolean; reason?: string }>
}

function editPayload(jwt: string, edit: (payload: any) => void): string {
  const [header, body, signature] = jwt.split('.')
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  edit(payload)
  return [header, Buffer.from(JSON.stringify(payload)).toString('base64url'), signature].join('.')
}

async function checkRejections(agent: SmokeAgent, issuer: Issuer, type: string, holder: string): Promise<void> {
  const dcql = agent.dependencyManager.resolve(DcqlService)
  const result = await dcql.getCredentialsForRequest(agent.context, query(type))
  const { encodedDcqlPresentation } = await dcql.createPresentation(agent.context, {
    credentialQueryToCredential: dcql.selectCredentialsForRequest(result),
    challenge: NONCE,
    domain: AUDIENCE,
  })
  const vp = encodedDcqlPresentation.badge[0] as string

  const rejected = async (name: string, presentation: string, reason: RegExp, expected?: any) => {
    const outcome = await verify(agent.context, presentation, expected)
    assert(!outcome.verified && reason.test(outcome.reason ?? ''), `${name} is rejected (${outcome.reason})`)
  }

  assert((await verify(agent.context, vp)).verified, 'the untouched presentation is accepted')
  await rejected('another nonce', vp, /nonce/, { nonce: 'other', audience: AUDIENCE })
  await rejected('another audience', vp, /aud/, { nonce: NONCE, audience: 'other' })
  await rejected(
    'a changed presentation',
    editPayload(vp, (payload) => (payload.id = 'urn:uuid:3978344f-8596-4c3a-a978-8fcaba3903c5')),
    /signature/i,
  )

  // Presentations that are signed correctly, by the subject or by somebody else
  const record = (await agent.w3cV2Credentials.getAll()).find((r) =>
    r.firstCredential.resolvedCredential.type.includes(type),
  )
  const envelope = (jwt: string) =>
    JsonTransformer.fromJSON(
      { '@context': V2, type: 'EnvelopedVerifiableCredential', id: `data:application/vc+jwt,${jwt}` },
      W3cV2EnvelopedVerifiableCredential,
    )
  const sign = async (presenter: string, jwt: string) => {
    const signed = await agent.dependencyManager.resolve(W3cV2CredentialService).signPresentation(agent.context, {
      format: ClaimFormat.JwtW3cVp,
      presentation: new W3cV2Presentation({ holder: presenter, verifiableCredential: [envelope(jwt)] }),
      challenge: NONCE,
      domain: AUDIENCE,
    } as any)
    return signed.encoded as string
  }
  const credential = record?.encoded as string
  assert((await verify(agent.context, await sign(holder, credential))).verified, 'the subject can present it')
  await rejected(
    'a changed credential',
    await sign(
      holder,
      editPayload(credential, (p) => (p.credentialSubject.name = 'Mallory')),
    ),
    /signature/i,
  )
  await rejected(
    'a presenter that is not the subject',
    await sign(await createHolder(agent), credential),
    /does not authenticate credential subject/,
  )
  await rejected(
    'a credential that names another issuer',
    await sign(
      holder,
      editPayload(credential, (p) => (p.issuer = `${issuer.did}.other`)),
    ),
    /./,
  )
}

async function main(): Promise<void> {
  const app = express()
  app.disable('x-powered-by')
  app.get('/status-lists/:id', (request, response) => {
    const list = statusLists.get(request.path)
    if (list) response.json(list)
    else response.status(404).end()
  })
  const server: Server = await new Promise((resolve) => {
    const listening = app.listen(0, () => resolve(listening))
  })
  const baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`
  process.env.STATUS_LIST_SERVER_URL = baseUrl
  const agent = createAgent(app, baseUrl)
  await agent.initialize()

  try {
    await agent.modules.openid4vc.verifier.createVerifier({ verifierId: VERIFIER_ID })
    const holder = await createHolder(agent)
    const issuers = {
      Ed25519VerificationKey2018: await createIssuer(agent, 'Ed25519VerificationKey2018'),
      JsonWebKey2020: await createIssuer(agent, 'JsonWebKey2020'),
    }
    const requestSigner = issuers.Ed25519VerificationKey2018.verificationMethod
    const present = (dcqlQuery: any) => presentOverHttp(agent, requestSigner, dcqlQuery)

    for (const [keyType, issuer] of Object.entries(issuers)) {
      console.log(`\n[vc+jwt from a ${keyType} issuer]`)
      const type = `Badge${keyType}`
      const record = await issue(agent, { model: 'v2.0', issuer, holder, type })
      const outcome = await present(query(type, [{ path: ['credentialSubject', 'name'], values: ['Alice'] }]))
      assert(outcome.selected === record.id, 'the wallet matches the credential')
      assert(outcome.state === 'ResponseVerified', `the verifier accepts it (${outcome.error ?? 'no error'})`)
      const [presentation] = outcome.response.dcql.presentations.badge
      assert(presentation.claimFormat === 'vp+jwt', 'the stored response is read back as a vp+jwt')
      await checkRejections(agent, issuer, type, holder)
    }

    for (const model of ['v1.1', 'v2.0'] as const) {
      console.log(`\n[Bitstring status of a VCDM ${model} JWT credential]`)
      const issuer = issuers.Ed25519VerificationKey2018
      const statusList = `${baseUrl}/status-lists/${model}`
      const type = `Revocable${model.replace('.', '')}`
      await issue(agent, { model, issuer, holder, type, statusList })
      const unreadable = await present(query(type)).catch((error) => ({ state: 'Error', error: String(error) }))
      assert(unreadable.state === 'Error', `rejected while the list cannot be read (${unreadable.error})`)
      await publishStatusList(agent, issuer, statusList, false)
      const before = await present(query(type))
      assert(before.state === 'ResponseVerified', `accepted before revocation (${before.error ?? 'no error'})`)
      await publishStatusList(agent, issuer, statusList, true)
      const after = await present(query(type))
      assert(
        after.state === 'Error' && /Credential status is revocation/.test(after.error ?? ''),
        'rejected afterwards',
      )
    }

    console.log('\n[a wallet with a VCDM 1.1 and a 2.0 credential of one type]')
    // The 2.0 credential is stored first, so the order of storage does not explain the result
    const issuer = issuers.JsonWebKey2020
    const second = await issue(agent, { model: 'v2.0', issuer, holder, type: 'Both' })
    const first = await issue(agent, { model: 'v1.1', issuer, holder, type: 'Both' })
    const matches = await agent.dependencyManager
      .resolve(DcqlService)
      .getCredentialsForRequest(agent.context, query('Both'))
    assert(matches.credential_matches.badge.valid_credentials?.length === 2, 'both match')
    const automatic = await present(query('Both'))
    assert(automatic.selected === first.id && automatic.state === 'ResponseVerified', 'the 1.1 credential is chosen')
    for (const [context, record] of [
      [V1, first],
      [V2, second],
    ] as const) {
      const pinned = await present(query('Both', [{ path: ['@context', 0], values: [context] }]))
      assert(
        pinned.selected === record.id && pinned.state === 'ResponseVerified',
        `a query for ${context} selects its credential`,
      )
    }
    console.log('\n[SD-JWT credentials keep working]')
    const signer = issuers.Ed25519VerificationKey2018
    const sdJwtVc = await agent.sdJwtVc.sign({
      issuer: { method: 'did', didUrl: signer.verificationMethod },
      holder: { method: 'did', didUrl: `${holder}#${holder.slice('did:key:'.length)}` },
      payload: { vct: 'https://credentials.example/badge', name: 'Alice' },
      disclosureFrame: { _sd: ['name'] },
    })
    await agent.sdJwtVc.store({
      record: new SdJwtVcRecord({ credentialInstances: [{ compactSdJwtVc: sdJwtVc.compact }] }),
    })
    const sdJwtOutcome = await present({
      credentials: [{ id: 'badge', format: 'dc+sd-jwt', meta: { vct_values: ['https://credentials.example/badge'] } }],
    })
    assert(sdJwtOutcome.state === 'ResponseVerified', `dc+sd-jwt is accepted (${sdJwtOutcome.error ?? 'no error'})`)

    const w3cList = `${baseUrl}/status-lists/w3c-sd-jwt`
    const w3cSdJwt = await agent.w3cV2Credentials.signCredential({
      format: ClaimFormat.SdJwtW3cVc,
      alg: 'EdDSA',
      verificationMethod: signer.verificationMethod,
      holder: { method: 'did', didUrl: `${holder}#${holder.slice('did:key:'.length)}` },
      credential: JsonTransformer.fromJSON(
        credentialJson({ model: 'v2.0', issuer: signer, holder, type: 'W3cSdJwt', statusList: w3cList }),
        W3cV2Credential,
      ),
    } as any)
    await agent.w3cV2Credentials.store({ record: W3cV2CredentialRecord.fromCredential(w3cSdJwt as any) })
    const w3cSdJwtQuery = { credentials: [{ ...query('W3cSdJwt').credentials[0], format: 'vc+sd-jwt' }] }
    await publishStatusList(agent, signer, w3cList, false)
    const w3cBefore = await present(w3cSdJwtQuery)
    assert(w3cBefore.state === 'ResponseVerified', `W3C vc+sd-jwt is accepted (${w3cBefore.error ?? 'no error'})`)
    await publishStatusList(agent, signer, w3cList, true)
    const w3cAfter = await present(w3cSdJwtQuery)
    assert(/Credential status is revocation/.test(w3cAfter.error ?? ''), 'W3C vc+sd-jwt is rejected after revocation')
    console.log('\nALL CASES PASSED')
  } finally {
    server.close()
    await agent.shutdown()
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  },
)
