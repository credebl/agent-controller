import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Starts the built agent-controller three times with `TRUST_LIST_DIDS_ENABLED=true` and throw-away SQLite wallets: a
 * dedicated and a multi-tenant agent reading a local trust list (NoAuth), and a multi-tenant agent asking a stand-in for
 * the trust service (ClientAuth, trust-service 0.2.0 request/response). It then signs and verifies a W3C JSON-LD
 * credential over HTTP while the trust changes. Only the trust service is stood in for. Opt-in:
 * `bun run test:did-trust-list`, which builds first.
 */
const enabled = process.env.DID_TRUST_LIST_INTEGRATION === '1'
const describeLive = enabled ? describe : describe.skip

const repoRoot = resolve(__dirname, '..', '..')
const basePort = Number(process.env.DID_TRUST_LIST_BASE_PORT ?? 4321)
const apiKey = `did-trust-list-${randomBytes(16).toString('hex')}`

// The trust list the agents fetch from TRUST_LIST_URL; `null` answers 503.
let trustListBody: unknown = null
// ClientAuth stand-in: the DIDs `POST /api/dids/verify` reports as verified, and the requests it received.
let trustServiceDids: string[] = []
const didVerifyRequests: Array<Record<string, unknown>> = []
const platformToken = `x.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString('base64url')}.y`

interface LiveAgent {
  url: string
  process: ChildProcess
  output: string
  workDir: string
}

async function call(baseUrl: string, path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      connection: 'close',
      ...(init.token ? { authorization: init.token } : {}),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
  const text = await response.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = { text }
  }
  return { status: response.status, body }
}

async function startAgent(
  name: string,
  adminPort: number,
  tenancy: boolean,
  trustEnv: Record<string, string>,
): Promise<LiveAgent> {
  const workDir = mkdtempSync(join(tmpdir(), `did-trust-list-${name}-`))
  const configPath = join(workDir, 'cliConfig.json')
  const didcommPort = adminPort + 1
  writeFileSync(
    configPath,
    JSON.stringify({
      label: `DID trust list (${name})`,
      walletId: `did-trust-list-${name}`,
      walletKey: `did-trust-list-${name}`,
      walletType: 'sqlite',
      walletUrl: 'unused',
      walletAccount: 'unused',
      walletPassword: 'unused',
      walletAdminAccount: 'unused',
      walletAdminPassword: 'unused',
      walletScheme: 'ProfilePerWallet',
      walletMaxConnections: 5,
      walletConnectTimeout: 30,
      walletIdleTimeout: 30,
      indyLedger: [],
      endpoint: [`http://127.0.0.1:${didcommPort}`],
      logLevel: 2,
      inboundTransport: [{ transport: 'http', port: didcommPort }],
      outboundTransport: ['http'],
      adminPort,
      tenancy,
    }),
  )

  const child = spawn(process.execPath, [join(repoRoot, 'bin', 'afj-rest.js'), 'start', '--config', configPath], {
    cwd: workDir,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: workDir,
      // Production for the fail-closed check; 'PROD' would also require APP_URL.
      NODE_ENV: 'production',
      AGENT_HTTP_URL: `http://127.0.0.1:${didcommPort}`,
      API_KEY: apiKey,
      PURGE_ENABLED: 'false',
      TRUST_LIST_DIDS_ENABLED: 'true',
      ...trustEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const agent: LiveAgent = { url: `http://127.0.0.1:${adminPort}`, process: child, output: '', workDir }
  child.stdout?.on('data', (chunk) => (agent.output += chunk.toString()))
  child.stderr?.on('data', (chunk) => (agent.output += chunk.toString()))

  try {
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`${name} agent exited with ${child.exitCode}:\n${agent.output}`)
      try {
        if ((await call(agent.url, '/agent/token', { method: 'POST', token: apiKey })).status === 200) return agent
      } catch {
        // not listening yet
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 500))
    }
    throw new Error(`${name} agent did not start within 90s:\n${agent.output}`)
  } catch (error) {
    // The caller never received the agent, so it cannot clean up. Stop the child and remove its temporary directory here.
    await stopAgent(agent)
    throw error
  }
}

async function stopAgent(agent: LiveAgent | undefined) {
  if (!agent) return
  if (agent.process.exitCode === null) {
    const exited = new Promise((resolveExit) => agent.process.once('exit', resolveExit))
    agent.process.kill('SIGTERM')
    await Promise.race([exited, new Promise((resolveWait) => setTimeout(resolveWait, 10_000).unref())])
    if (agent.process.exitCode === null) agent.process.kill('SIGKILL')
  }
  rmSync(agent.workDir, { recursive: true, force: true })
}

/** Creates a did:key and signs a W3C JSON-LD (VCDM 1.1) credential with it, through the agent's HTTP API. */
async function issueCredential(baseUrl: string, token: string) {
  const created = await call(baseUrl, '/dids/write', {
    method: 'POST',
    token,
    body: { method: 'key', keyType: 'ed25519' },
  })
  expect(created.status).toBe(200)
  const did = created.body.did as string
  const verificationMethod = (created.body.didDocument as { verificationMethod: Array<{ id: string }> })
    .verificationMethod[0].id

  const signed = await call(baseUrl, '/agent/credential/sign?dataTypeToSign=jsonLd&storeCredential=false', {
    method: 'POST',
    token,
    body: {
      credential: {
        '@context': ['https://www.w3.org/2018/credentials/v1', { '@vocab': 'https://example.com/vocab#' }],
        type: ['VerifiableCredential', 'DegreeCredential'],
        issuer: did,
        issuanceDate: new Date().toISOString(),
        credentialSubject: { id: 'did:example:holder', degree: 'BSc' },
      },
      verificationMethod,
      proofType: 'Ed25519Signature2018',
    },
  })
  expect(signed.status).toBe(200)
  return { did, credential: signed.body }
}

describeLive('DID issuer trust list over HTTP', () => {
  let trustList: Server
  let dedicated: LiveAgent | undefined
  let multiTenant: LiveAgent | undefined
  let clientAuth: LiveAgent | undefined

  beforeAll(async () => {
    if (!existsSync(join(repoRoot, 'build', 'cli.js'))) {
      throw new Error('build/ is missing: run `bun run build` (or `bun run test:did-trust-list`) first')
    }
    trustList = createServer((req, res) => {
      const json = (status: number, body: unknown) =>
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
      if (req.url === '/token') return json(200, { data: { access_token: platformToken } })
      if (req.url === '/api/dids/verify') {
        let raw = ''
        req.on('data', (chunk) => (raw += chunk))
        req.on('end', () => {
          const body = JSON.parse(raw) as Record<string, unknown>
          didVerifyRequests.push(body)
          json(200, { verified: trustServiceDids.includes(body.did as string) })
        })
        return
      }
      if (trustListBody === null) return res.writeHead(503).end()
      json(200, trustListBody)
    })
    await new Promise<void>((resolveListen) => trustList.listen(0, '127.0.0.1', resolveListen))
    const address = trustList.address() as { port: number }
    const trustBase = `http://127.0.0.1:${address.port}`
    const noAuth = { TRUST_SERVICE_AUTH_TYPE: 'NoAuth', TRUST_LIST_URL: `${trustBase}/trust-list.json` }

    dedicated = await startAgent('dedicated', basePort, false, noAuth)
    multiTenant = await startAgent('multi-tenant', basePort + 10, true, noAuth)
    clientAuth = await startAgent('client-auth', basePort + 20, true, {
      TRUST_SERVICE_AUTH_TYPE: 'ClientAuth',
      TRUST_SERVICE_TOKEN_URL: `${trustBase}/token`,
      TRUST_SERVICE_CLIENT_ID: 'did-trust-list-test',
      TRUST_SERVICE_CLIENT_SECRET: 'did-trust-list-test',
      TRUST_LIST_URL: `${trustBase}/api/x509-certificates/validate`,
      TRUST_SERVICE_DID_VERIFY_URL: `${trustBase}/api/dids/verify`,
    })
  }, 240_000)

  afterAll(async () => {
    await Promise.all([stopAgent(dedicated), stopAgent(multiTenant), stopAgent(clientAuth)])
    trustList?.close()
  })

  async function contexts() {
    const dedicatedToken = (await call(dedicated!.url, '/agent/token', { method: 'POST', token: apiKey })).body.token
    const rootToken = (await call(multiTenant!.url, '/agent/token', { method: 'POST', token: apiKey })).body
      .token as string
    const tenant = await call(multiTenant!.url, '/multi-tenancy/create-tenant', {
      method: 'POST',
      token: rootToken,
      body: { config: { label: `did-trust-list-tenant-${Date.now()}` } },
    })
    expect(tenant.status).toBe(200)
    return [
      { name: 'dedicated agent', url: dedicated!.url, token: dedicatedToken as string },
      { name: 'tenant of a multi-tenant agent', url: multiTenant!.url, token: tenant.body.token as string },
    ]
  }

  it('accepts only DID-signed credentials whose issuer is in the trust list, on dedicated and tenant agents', async () => {
    for (const context of await contexts()) {
      const { did, credential } = await issueCredential(context.url, context.token)
      const verify = async () =>
        (
          await call(context.url, '/agent/credential/verify', {
            method: 'POST',
            token: context.token,
            body: { credential },
          })
        ).body

      trustListBody = { certificates: [], dids: [did] }
      expect({ context: context.name, ...(await verify()) }).toMatchObject({ context: context.name, isValid: true })

      trustListBody = { certificates: [], dids: ['did:web:someone-else.example.com'] }
      const untrusted = await verify()
      expect({ context: context.name, isValid: untrusted.isValid }).toEqual({ context: context.name, isValid: false })
      expect(JSON.stringify(untrusted)).toContain(`Signer did ${did} is not trusted`)

      trustListBody = { certificates: [], dids: [] }
      expect((await verify()).isValid).toBe(false)

      // The original array form has no DIDs, so with TRUST_LIST_DIDS_ENABLED nothing DID-signed is trusted.
      trustListBody = []
      expect((await verify()).isValid).toBe(false)

      // Unreachable trust list in production: fail closed.
      trustListBody = null
      expect((await verify()).isValid).toBe(false)
    }
  }, 120_000)

  it('asks the trust service (ClientAuth) with the tenant id, not the tenant- context id', async () => {
    const rootToken = (await call(clientAuth!.url, '/agent/token', { method: 'POST', token: apiKey })).body
      .token as string
    const tenant = await call(clientAuth!.url, '/multi-tenancy/create-tenant', {
      method: 'POST',
      token: rootToken,
      body: { config: { label: `did-trust-list-client-auth-${Date.now()}` } },
    })
    expect(tenant.status).toBe(200)
    const tenantId = tenant.body.id as string
    const token = tenant.body.token as string

    const { did, credential } = await issueCredential(clientAuth!.url, token)
    const verify = async () =>
      (await call(clientAuth!.url, '/agent/credential/verify', { method: 'POST', token, body: { credential } })).body

    trustServiceDids = [did]
    expect((await verify()).isValid).toBe(true)
    expect(didVerifyRequests.at(-1)).toEqual({ did, tenantId })

    trustServiceDids = []
    expect((await verify()).isValid).toBe(false)
  }, 120_000)
})
