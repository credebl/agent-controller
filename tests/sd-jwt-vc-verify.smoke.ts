/**
 * Verifies real SD-JWT VCs through `verifySdJwtVcCredential`. Run directly (Jest cannot load Credo):
 *
 *   bun run test:sd-jwt-verify
 */

import { JwsService, JwtPayload } from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { StatusList } from '@sd-jwt/jwt-status-list'
import { createServer } from 'node:http'

import { verifySdJwtVcCredential } from '../src/utils/sdJwtVcVerifier'
import { guardStatusListFetches } from '../src/utils/statusListFetchPolicy'
import { assert, createSmokeAgent, uuid } from './smokeTestHelpers'

async function main(): Promise<void> {
  const agent = createSmokeAgent({
    label: 'sd-jwt-smoke',
    storeId: `sd-jwt-${uuid()}`,
    storeKey: 'sd-jwt-smoke-key',
    fetchImpl: guardStatusListFetches(agentDependencies.fetch),
  })
  await agent.initialize()

  try {
    const newDid = async () => {
      const created = await agent.dids.create({
        method: 'key',
        options: { createKey: { type: { kty: 'OKP', crv: 'Ed25519' } } },
      })
      const didUrl = created.didState.didDocument?.verificationMethod?.[0]?.id as string
      return { did: created.didState.did as string, didUrl }
    }
    const issuer = await newDid()
    const holder = await newDid()
    const sdJwtVc = agent.sdJwtVc
    const verify = (input: any) => verifySdJwtVcCredential(agent.context, sdJwtVc, input)
    const sign = (payload: Record<string, unknown> = {}) =>
      sdJwtVc.sign({
        issuer: { method: 'did', didUrl: issuer.didUrl },
        holder: { method: 'did', didUrl: holder.didUrl },
        payload: { vct: 'https://example.com/vct/id', given_name: 'Alice', family_name: 'Doe', ...payload },
        disclosureFrame: { _sd: ['given_name', 'family_name'] },
      })

    const { compact } = await sign()

    const valid = await verify({ credential: compact })
    assert(valid.isValid && valid.verified, `issued SD-JWT VC verifies (${valid.error})`)
    assert(valid.claims?.given_name === 'Alice', 'disclosed claims are returned')
    assert(!valid.keyBinding.present && !valid.keyBinding.verified, 'no key binding reported')

    const [jwt, ...rest] = compact.split('~')
    const [header, payload, signature] = jwt.split('.')
    const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1)
    const tampered = await verify({ credential: [`${header}.${payload}.${flipped}`, ...rest].join('~') })
    assert(!tampered.isValid && tampered.error && !tampered.claims, `tampered signature fails: ${tampered.error}`)

    const garbage = await verify({ credential: 'not-an-sd-jwt~' })
    assert(!garbage.isValid && garbage.error, `malformed input fails: ${garbage.error}`)

    const expired = await verify({ credential: (await sign({ exp: Math.floor(Date.now() / 1000) - 3600 })).compact })
    assert(!expired.isValid, `expired credential fails: ${expired.error}`)

    const onlyOne = await verify({
      credential: [jwt, rest[0], ''].join('~'),
      requiredClaimKeys: ['given_name', 'family_name'],
    })
    assert(!onlyOne.isValid, `withheld required claim fails: ${onlyOne.error}`)

    const trusted = await verify({ credential: compact, trustedIssuers: [{ method: 'did', issuance: issuer.did }] })
    assert(trusted.isValid, 'trusted issuer passes')
    const untrusted = await verify({ credential: compact, trustedIssuers: [{ method: 'did', issuance: holder.did }] })
    assert(!untrusted.isValid, `untrusted issuer fails: ${untrusted.error}`)
    const nobody = await verify({ credential: compact, trustedIssuers: [] })
    assert(!nobody.isValid, 'empty trusted issuer list trusts nobody')

    const keyBinding = { audience: 'https://verifier.example.com', nonce: 'nonce-123' }
    const presented = await sdJwtVc.present({
      sdJwtVc: compact,
      presentationFrame: { given_name: true },
      verifierMetadata: { ...keyBinding, issuedAt: Math.floor(Date.now() / 1000) },
    })
    const bound = await verify({ credential: presented, keyBinding })
    assert(bound.isValid && bound.keyBinding.verified, `key binding verifies (${bound.error})`)
    assert(bound.claims?.family_name === undefined, 'undisclosed claim is not returned')
    const unchecked = await verify({ credential: presented })
    assert(
      unchecked.isValid && unchecked.keyBinding.present && !unchecked.keyBinding.verified,
      'unchecked KB-JWT is reported',
    )
    const badNonce = await verify({ credential: presented, keyBinding: { ...keyBinding, nonce: 'other' } })
    assert(!badNonce.isValid, `wrong nonce fails: ${badNonce.error}`)
    const badAudience = await verify({ credential: presented, keyBinding: { ...keyBinding, audience: 'other' } })
    assert(!badAudience.isValid, `wrong audience fails: ${badAudience.error}`)
    const missingKb = await verify({ credential: compact, keyBinding })
    assert(!missingKb.isValid, `missing KB-JWT fails: ${missingKb.error}`)

    for (const bad of [
      { keyBinding: { audience: 'a', nonce: '' } },
      { trustedIssuers: [{ method: 'x509', issuance: ['cert'] }] },
      { requiredClaimKeys: 'given_name' },
      { verifyCredentialStatus: {} },
      { verifyCredentialStatus: 'no' },
    ]) {
      const rejected = await verify({ credential: compact, ...bad }).then(
        () => false,
        () => true,
      )
      assert(rejected, `rejects ${JSON.stringify(bad)}`)
    }

    // Revocation list that cannot be fetched must not pass
    const unreachable = await sign({ status: { status_list: { uri: 'http://127.0.0.1:1/list', idx: 0 } } })
    const statusChecked = await verify({ credential: unreachable.compact })
    assert(!statusChecked.isValid, `unreachable status list fails: ${statusChecked.error}`)
    const statusSkipped = await verify({ credential: unreachable.compact, verifyCredentialStatus: false })
    assert(statusSkipped.isValid, 'status check can be turned off')

    // Status list destinations come from the credential, so only allowed origins may be contacted
    const hits: string[] = []
    const listen = async (handler: Parameters<typeof createServer>[1]) => {
      const server = createServer(handler)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address() as { port: number }
      return { server, origin: `http://127.0.0.1:${address.port}` }
    }
    const internal = await listen((request, response) => {
      hits.push(`internal${request.url}`)
      response.writeHead(500).end('internal-secret')
    })
    let statusListJwt = ''
    const allowed = await listen((request, response) => {
      hits.push(`allowed${request.url}`)
      if (request.url === '/signed') {
        response.writeHead(200, { 'content-type': 'application/statuslist+jwt' }).end(statusListJwt)
        return
      }
      if (request.url === '/redirect') response.writeHead(302, { location: `${internal.origin}/redirected` }).end()
      else if (request.url === '/stalled') response.writeHead(200).write('never finished')
      else response.writeHead(500).end('internal-secret')
    })
    process.env.STATUS_LIST_ALLOWED_ORIGINS = allowed.origin

    const verifyWithStatus = async (uri: string, idx = 0) =>
      verify({ credential: (await sign({ status: { status_list: { uri, idx } } })).compact })

    // Entry 0 is valid, entry 1 is revoked
    const statusList = new StatusList([0, 1, 0, 0, 0, 0, 0, 0], 1)
    const [issuerDid] = await agent.dids.getCreatedDids({ did: issuer.did })
    statusListJwt = await agent.dependencyManager.resolve(JwsService).createJwsCompact(agent.context, {
      keyId: issuerDid.keys?.[0].kmsKeyId as string,
      payload: new JwtPayload({
        iss: issuer.did,
        sub: `${allowed.origin}/signed`,
        iat: Math.floor(Date.now() / 1000),
        additionalClaims: { status_list: { bits: 1, lst: statusList.compressStatusList() } },
      }),
      protectedHeaderOptions: { alg: 'EdDSA', typ: 'statuslist+jwt', kid: issuer.didUrl },
    })

    try {
      const blocked = await verifyWithStatus(`${internal.origin}/list`)
      assert(!blocked.isValid && hits.length === 0, `disallowed origin is not contacted: ${blocked.error}`)
      const failed = await verifyWithStatus(`${allowed.origin}/list`)
      assert(!failed.isValid && hits.join() === 'allowed/list', 'allowed origin is contacted')
      assert(!failed.error?.includes('internal-secret'), `response body is not returned: ${failed.error}`)
      const active = await verifyWithStatus(`${allowed.origin}/signed`, 0)
      assert(active.isValid, `credential whose status is not set verifies (${active.error})`)
      const revoked = await verifyWithStatus(`${allowed.origin}/signed`, 1)
      assert(
        !revoked.isValid && !revoked.claims && revoked.error === 'Status is not valid',
        `revoked credential is reported as such: ${revoked.error}`,
      )
      const redirected = await verifyWithStatus(`${allowed.origin}/redirect`)
      assert(
        !redirected.isValid && hits.includes('allowed/redirect') && !hits.some((hit) => hit.startsWith('internal')),
        'redirect is requested and not followed',
      )
      const stalled = await verifyWithStatus(`${allowed.origin}/stalled`)
      assert(!stalled.isValid && hits.includes('allowed/stalled'), 'a stalled response body times out')
    } finally {
      internal.server.close()
      allowed.server.closeAllConnections()
      allowed.server.close()
    }

    console.log('\nAll SD-JWT VC verification checks passed')
  } finally {
    await agent.shutdown()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
