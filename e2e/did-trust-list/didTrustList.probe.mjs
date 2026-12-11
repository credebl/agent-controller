#!/usr/bin/env node
/**
 * DID issuer trust list probe. Signs one credential per format with an issuer DID, then verifies it under each trust
 * list state, using Credo's own trusted-issuer enforcement and the controller's `createDidTrustListHook`.
 *
 * Formats: ldp_vc (VCDM 1.1, Credo), ldp_vc (VCDM 2.0, controller verifier), ldp_vp (VCDM 2.0 presentation),
 * jwt_vc_json, vc+sd-jwt and dc+sd-jwt.
 *
 * A local HTTP server plays `TRUST_LIST_URL` (NoAuth), and the platform token endpoint plus the trust service's
 * `POST /api/dids/verify` (ClientAuth, same request/response as trust-service 0.2.0). Runs in memory, so it only needs
 * `bun run build`.
 *
 * Usage: node e2e/did-trust-list/didTrustList.probe.mjs [--json]
 */
import { AskarModule } from '@credo-ts/askar'
import {
  Agent,
  ClaimFormat,
  ConsoleLogger,
  CREDENTIALS_CONTEXT_V1_URL,
  DidsModule,
  JsonTransformer,
  KeyDidRegistrar,
  KeyDidResolver,
  LogLevel,
  SdJwtVcModule,
  W3cCredential,
  W3cCredentialsModule,
} from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { askar } from '@openwallet-foundation/askar-nodejs'
import { createServer } from 'node:http'

import { createDidTrustListHook } from '../../build/utils/trustList.js'
import { CREDENTIALS_V2_CONTEXT_URL } from '../../build/vc-jsonld/constants.js'
import { signV2Credential } from '../../build/vc-jsonld/signV2Credential.js'
import { signV2Presentation, verifyV2Presentation } from '../../build/vc-jsonld/v2Presentation.js'
import { verifyV2Credential } from '../../build/vc-jsonld/verifyV2Credential.js'

const JSON_OUTPUT = process.argv.includes('--json')
const results = []

function record(state, format, expected, actual, detail) {
  const status = expected === actual ? 'PASS' : 'FAIL'
  results.push({ state, format, expected, actual, status, detail })
  if (!JSON_OUTPUT) {
    console.log(
      `${status}  ${state.padEnd(30)} ${format.padEnd(16)} expected=${expected.padEnd(8)} got=${actual} ${detail ?? ''}`,
    )
  }
}

// Trust list / trust service: the NoAuth body and the ClientAuth DIDs are swapped per scenario; `null` answers 503.
let trustListBody = null
let trustServiceDids = null
const didVerifyRequests = []
const token = `x.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString('base64url')}.y`
const server = createServer((req, res) => {
  const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  if (req.url === '/token') return json(200, { data: { access_token: token } })
  if (req.url === '/api/dids/verify') {
    let raw = ''
    req
      .on('data', (chunk) => (raw += chunk))
      .on('end', () => {
        const body = JSON.parse(raw)
        didVerifyRequests.push({ body, authorization: req.headers.authorization })
        if (trustServiceDids === null) return json(500, { error: 'unavailable' })
        json(200, { verified: trustServiceDids.includes(body.did) })
      })
    return
  }
  if (trustListBody === null) return res.writeHead(503).end()
  json(200, trustListBody)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}`
process.env.TRUST_LIST_URL = `${baseUrl}/trust-list.json`
process.env.TRUST_SERVICE_TOKEN_URL = `${baseUrl}/token`
process.env.TRUST_SERVICE_CLIENT_ID = 'did-trust-list-probe'
process.env.TRUST_SERVICE_CLIENT_SECRET = 'probe-secret'
process.env.TRUST_SERVICE_DID_VERIFY_URL = `${baseUrl}/api/dids/verify`
process.env.TRUST_SERVICE_AUTH_TYPE = 'NoAuth'
process.env.NODE_ENV = 'PROD'
delete process.env.ALLOW_TRUST_LIST_FALLBACK

const suffix = Date.now().toString(36)
const agent = new Agent({
  config: {
    label: 'did-trust-list-probe',
    logger: new ConsoleLogger(LogLevel.off),
    getTrustedIssuersForVerification: createDidTrustListHook({ isDedicated: true }),
  },
  dependencies: agentDependencies,
  modules: {
    askar: new AskarModule({
      askar,
      store: { id: `dtl-${suffix}`, key: `dtl-${suffix}`, database: { type: 'sqlite', config: { inMemory: true } } },
    }),
    dids: new DidsModule({ registrars: [new KeyDidRegistrar()], resolvers: [new KeyDidResolver()] }),
    w3cCredentials: new W3cCredentialsModule(),
    sdJwtVc: new SdJwtVcModule(),
  },
})
await agent.initialize()

async function createDidKey() {
  const { keyId } = await agent.kms.createKey({ type: { kty: 'OKP', crv: 'Ed25519' } })
  const created = await agent.dids.create({ method: 'key', options: { keyId } })
  return { did: created.didState.did, verificationMethod: created.didState.didDocument.assertionMethod[0] }
}

const issuer = await createDidKey()
const holder = await createDidKey()
const otherDid = (await createDidKey()).did

function v1Credential() {
  return JsonTransformer.fromJSON(
    {
      '@context': [CREDENTIALS_CONTEXT_V1_URL, { '@vocab': 'https://example.com/vocab#' }],
      type: ['VerifiableCredential', 'DegreeCredential'],
      issuer: issuer.did,
      issuanceDate: new Date().toISOString(),
      credentialSubject: { id: holder.did, degree: 'BSc' },
    },
    W3cCredential,
  )
}

// Sign once with no trust list active; every scenario then verifies the same credentials.
process.env.TRUST_LIST_DIDS_ENABLED = 'false'
const ldpV1 = await agent.w3cCredentials.signCredential({
  format: ClaimFormat.LdpVc,
  credential: v1Credential(),
  verificationMethod: issuer.verificationMethod,
  proofType: 'Ed25519Signature2018',
})
const jwtVc = await agent.w3cCredentials.signCredential({
  format: ClaimFormat.JwtVc,
  alg: 'EdDSA',
  credential: v1Credential(),
  verificationMethod: issuer.verificationMethod,
})
const ldpV2 = await signV2Credential(agent.context, {
  verificationMethod: issuer.verificationMethod,
  credential: {
    '@context': [CREDENTIALS_V2_CONTEXT_URL, { '@vocab': 'https://example.com/vocab#' }],
    type: ['VerifiableCredential', 'DegreeCredential'],
    issuer: issuer.did,
    credentialSubject: { id: holder.did, degree: 'BSc' },
  },
})
const vpV2 = await signV2Presentation(agent.context, {
  credentials: [ldpV2],
  verificationMethod: holder.verificationMethod,
  challenge: 'probe-challenge',
})
const sdJwts = {}
for (const headerType of ['vc+sd-jwt', 'dc+sd-jwt']) {
  sdJwts[headerType] = (
    await agent.sdJwtVc.sign({
      payload: { vct: 'https://example.com/degree', iss: issuer.did, sub: holder.did, degree: 'BSc' },
      issuer: { method: 'did', didUrl: issuer.verificationMethod },
      headerType,
    })
  ).compact
}

const verifiers = {
  'ldp_vc v1': async () => (await agent.w3cCredentials.verifyCredential({ credential: ldpV1 })).isValid,
  'ldp_vc v2': async () => (await verifyV2Credential(agent.context, { credential: ldpV2 })).isValid,
  'ldp_vp v2': async () =>
    (await verifyV2Presentation(agent.context, { presentation: vpV2, challenge: 'probe-challenge' })).isValid,
  jwt_vc_json: async () => (await agent.w3cCredentials.verifyCredential({ credential: jwtVc })).isValid,
  'vc+sd-jwt': async () => (await agent.sdJwtVc.verify({ compactSdJwtVc: sdJwts['vc+sd-jwt'] })).isValid,
  'dc+sd-jwt': async () => (await agent.sdJwtVc.verify({ compactSdJwtVc: sdJwts['dc+sd-jwt'] })).isValid,
}

const scenarios = [
  { state: 'disabled (no flag)', enabled: 'false', body: [], expected: 'accepted' },
  { state: 'issuer in dids', enabled: 'true', body: { certificates: [], dids: [issuer.did] }, expected: 'accepted' },
  {
    state: 'issuer DID URL in dids',
    enabled: 'true',
    body: { dids: [issuer.verificationMethod] },
    expected: 'accepted',
  },
  { state: 'other DID only', enabled: 'true', body: { dids: [otherDid] }, expected: 'rejected' },
  { state: 'empty dids', enabled: 'true', body: { certificates: [], dids: [] }, expected: 'rejected' },
  { state: 'array form (no dids)', enabled: 'true', body: [], expected: 'rejected' },
  { state: 'trust list unreachable', enabled: 'true', body: null, expected: 'rejected' },
  {
    state: 'unreachable + fallback (DEV)',
    enabled: 'true',
    body: null,
    expected: 'accepted',
    env: { NODE_ENV: 'DEV', ALLOW_TRUST_LIST_FALLBACK: 'true' },
  },
  {
    state: 'unreachable + fallback (PROD)',
    enabled: 'true',
    body: null,
    expected: 'rejected',
    env: { NODE_ENV: 'PROD', ALLOW_TRUST_LIST_FALLBACK: 'true' },
  },
  {
    state: 'ClientAuth: issuer verified',
    auth: 'ClientAuth',
    enabled: 'true',
    dids: [issuer.did],
    expected: 'accepted',
  },
  {
    state: 'ClientAuth: issuer not verified',
    auth: 'ClientAuth',
    enabled: 'true',
    dids: [otherDid],
    expected: 'rejected',
  },
  { state: 'ClientAuth: service error', auth: 'ClientAuth', enabled: 'true', dids: null, expected: 'rejected' },
]

try {
  for (const scenario of scenarios) {
    process.env.TRUST_LIST_DIDS_ENABLED = scenario.enabled
    process.env.NODE_ENV = scenario.env?.NODE_ENV ?? 'PROD'
    if (scenario.env?.ALLOW_TRUST_LIST_FALLBACK)
      process.env.ALLOW_TRUST_LIST_FALLBACK = scenario.env.ALLOW_TRUST_LIST_FALLBACK
    else delete process.env.ALLOW_TRUST_LIST_FALLBACK
    trustListBody = scenario.body ?? null
    trustServiceDids = scenario.dids ?? null
    process.env.TRUST_SERVICE_AUTH_TYPE = scenario.auth ?? 'NoAuth'

    for (const [format, verify] of Object.entries(verifiers)) {
      let actual
      let detail = ''
      try {
        actual = (await verify()) ? 'accepted' : 'rejected'
      } catch (error) {
        actual = 'rejected'
        detail = `(threw: ${error.message.slice(0, 80)})`
      }
      record(scenario.state, format, scenario.expected, actual, detail)
    }
  }
  // The trust service gets the issuer DID (not the DID URL) with the platform token; a dedicated agent sends no tenant.
  const request = didVerifyRequests.at(-1)
  record(
    'ClientAuth: request shape',
    'POST dids/verify',
    'ok',
    request?.body?.did === issuer.did &&
      request?.body?.tenantId === undefined &&
      request?.authorization === `Bearer ${token}`
      ? 'ok'
      : 'wrong',
    JSON.stringify(request?.body),
  )
} finally {
  await agent.shutdown()
  server.close()
}

const failed = results.filter((result) => result.status === 'FAIL').length
const passed = results.length - failed
if (JSON_OUTPUT) console.log(JSON.stringify({ passed, failed, results }, null, 2))
else console.log(`\nSummary: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
