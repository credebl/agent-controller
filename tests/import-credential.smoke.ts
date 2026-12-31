/**
 * Imports credentials received outside OID4VCI into a holder wallet and presents them over OID4VP, with real Credo
 * agents. Credentials bound to a wallet key go to Credo's own verifier. Credo cannot request credentials without
 * holder binding, so those go to a minimal verifier that checks the `vp_token` it receives.
 *
 *   bun run test:import-credential
 */
import 'reflect-metadata'

import type { JsonObject } from '@credo-ts/core'

import { AskarModule } from '@credo-ts/askar'
import {
  Agent,
  ClaimFormat,
  ConsoleLogger,
  DidDocument,
  DidsModule,
  JsonTransformer,
  JwsService,
  JwtPayload,
  KeyDidRegistrar,
  KeyDidResolver,
  Kms,
  LogLevel,
  W3cCredential,
  W3cCredentialsModule,
  W3cV2Credential,
  W3cV2CredentialsModule,
  X509Module,
  getPublicJwkFromVerificationMethod,
} from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { OpenId4VcModule } from '@credo-ts/openid4vc'
import { askar } from '@openwallet-foundation/askar-nodejs'
import express from 'express'

import { credentialImportService } from '../src/controllers/openid4vc/holder/credentialImport.service'
import { holderService } from '../src/controllers/openid4vc/holder/holder.service'
import { encodeBitstring } from '../src/utils/bitstring'
import { CustomDocumentLoader } from '../src/utils/customDocumentLoader'
import '../src/utils/oid4vc-agent'
import { verifyW3cCredential } from '../src/utils/w3cCredentialVerifier'
import { signV2Credential } from '../src/vc-jsonld/signV2Credential'
import { assert, uuid } from './smokeTestHelpers'

const V1 = 'https://www.w3.org/2018/credentials/v1'
const V2 = 'https://www.w3.org/ns/credentials/v2'
const VOCAB = 'https://example.org/vocab#'
const day = 24 * 3600 * 1000
const iso = (offset: number) => new Date(Date.now() + offset).toISOString().replace(/\.\d+Z$/, 'Z')

/** The certificates both agents trust, as a trust list would return them. */
let trustedCertificates: string[] = []

function createAgent(label: string, app?: express.Express, baseUrl?: string) {
  return new Agent({
    config: {
      allowInsecureHttpUrls: true,
      label,
      logger: new ConsoleLogger(process.env.DEBUG ? LogLevel.debug : LogLevel.off),
    },
    dependencies: agentDependencies,
    modules: {
      askar: new AskarModule({
        askar,
        store: { id: `${label}-${uuid()}`, key: 'smoke', database: { type: 'sqlite', config: { inMemory: true } } },
      }),
      dids: new DidsModule({ registrars: [new KeyDidRegistrar()], resolvers: [new KeyDidResolver()] }),
      w3cCredentials: new W3cCredentialsModule({ documentLoader: CustomDocumentLoader }),
      w3cV2Credentials: new W3cV2CredentialsModule(),
      x509: new X509Module({ getTrustedCertificatesForVerification: () => Promise.resolve(trustedCertificates) }),
      openid4vc: new OpenId4VcModule(app ? ({ app, verifier: { baseUrl } } as any) : {}),
    },
  }) as any
}

async function newDid(agent: any) {
  const { didState } = await agent.dids.create({
    method: 'key',
    options: { createKey: { type: { kty: 'OKP', crv: 'Ed25519' } } },
  })
  const [verificationMethod] = didState.didDocument.verificationMethod
  return { did: didState.did as string, didUrl: verificationMethod.id as string, verificationMethod }
}

async function main(): Promise<void> {
  const app = express()
  app.disable('x-powered-by')
  const server = app.listen(0)
  await new Promise((resolve) => server.once('listening', resolve))
  const origin = `http://localhost:${(server.address() as { port: number }).port}`
  process.env.STATUS_LIST_ALLOWED_ORIGINS = origin

  const issuerAgent = createAgent('issuer', app, `${origin}/oid4vp`)
  const holderAgent = createAgent('holder')
  await Promise.all([issuerAgent.initialize(), holderAgent.initialize()])

  try {
    const issuer = await newDid(issuerAgent)
    const holder = await newDid(holderAgent)
    const stranger = await newDid(issuerAgent)
    const request = { agent: holderAgent } as any
    const importIt = (credential: any, extra = {}) =>
      credentialImportService.importCredential(request, { credential, ...extra })

    const jwkOf = (verificationMethod: any) => ({
      method: 'jwk',
      jwk: Kms.PublicJwk.fromUnknown(getPublicJwkFromVerificationMethod(verificationMethod).toJson()),
    })
    const signSdJwt = async (vct: string, holderBinding?: any, payload = {}) =>
      (
        await issuerAgent.sdJwtVc.sign({
          issuer: { method: 'did', didUrl: issuer.didUrl },
          holder: holderBinding,
          payload: { vct, given_name: 'Alice', family_name: 'Doe', ...payload },
          disclosureFrame: { _sd: ['given_name', 'family_name'] },
        })
      ).compact as string

    type Extra = Record<string, unknown>
    const subject = (id?: string) => ({ ...(id ? { id } : {}), name: 'Alice' })
    const signV1 = async (type: string, id?: string, extra: Extra = {}): Promise<JsonObject> => {
      const credential = {
        '@context': [V1, { '@vocab': VOCAB }],
        type: ['VerifiableCredential', type],
        issuer: issuer.did,
        issuanceDate: iso(-2 * day),
        credentialSubject: subject(id),
        ...extra,
      }
      const signed = await issuerAgent.w3cCredentials.signCredential({
        format: ClaimFormat.LdpVc,
        credential: JsonTransformer.fromJSON(credential, W3cCredential),
        proofType: 'Ed25519Signature2018',
        verificationMethod: issuer.didUrl,
      })
      return signed.toJson()
    }
    const v2Body = (type: string, id?: string, extra: Extra = {}) => ({
      '@context': [V2, { '@vocab': VOCAB }],
      type: ['VerifiableCredential', type],
      issuer: issuer.did,
      validFrom: iso(-2 * day),
      credentialSubject: subject(id),
      ...extra,
    })
    const signV2Legacy = async (type: string, id?: string, extra: Extra = {}) =>
      (await signV2Credential(issuerAgent.context, {
        credential: v2Body(type, id, extra) as any,
        verificationMethod: issuer.didUrl,
      })) as JsonObject
    const signV2Di = async (type: string, id?: string, extra: Extra = {}): Promise<JsonObject> => {
      const signed = await issuerAgent.w3cV2Credentials.signCredential({
        format: 'di_vc',
        credential: JsonTransformer.fromJSON(v2Body(type, id, extra), W3cV2Credential),
        verificationMethod: issuer.didUrl,
        cryptosuite: 'eddsa-jcs-2022',
      })
      return signed.securedCredential
    }
    const signJwt = async (type: string, id?: string, extra: Extra = {}): Promise<string> => {
      const credential = {
        '@context': [V1],
        type: ['VerifiableCredential', type],
        issuer: issuer.did,
        issuanceDate: iso(-2 * day),
        credentialSubject: subject(id),
        ...extra,
      }
      const signed = await issuerAgent.w3cCredentials.signCredential({
        format: ClaimFormat.JwtVc,
        alg: 'EdDSA',
        credential: JsonTransformer.fromJSON(credential, W3cCredential),
        verificationMethod: issuer.didUrl,
      })
      return signed.serializedJwt
    }
    const editJwt = (jwt: string, edit: (claims: any) => void) => {
      const [head, body, signature] = jwt.split('.')
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString())
      edit(claims)
      return [head, Buffer.from(JSON.stringify(claims)).toString('base64url'), signature].join('.')
    }
    const w3c: Array<{
      name: string
      sign: (type: string, id?: string, extra?: Extra) => Promise<any>
      base?: string
      end: string
    }> = [
      { name: 'VCDM 1.1 JWT', sign: signJwt, end: 'expirationDate' },
      {
        name: 'VCDM 1.1',
        sign: signV1,
        base: 'https://www.w3.org/2018/credentials#VerifiableCredential',
        end: 'expirationDate',
      },
      {
        name: 'VCDM 2.0 Ed25519Signature2018',
        sign: signV2Legacy,
        base: 'https://www.w3.org/2018/credentials#VerifiableCredential',
        end: 'validUntil',
      },
      {
        name: 'VCDM 2.0 eddsa-jcs-2022',
        sign: signV2Di,
        base: 'https://www.w3.org/2018/credentials#VerifiableCredential',
        end: 'validUntil',
      },
    ]
    const sdQuery = (vct: string, extra: Extra = {}) => ({
      id: 'q',
      format: 'dc+sd-jwt',
      meta: { vct_values: [vct] },
      claims: [{ path: ['given_name'] }],
      ...extra,
    })
    // A JWT credential is matched by its types as written, a JSON-LD credential by its expanded types
    const w3cQuery = (base: string | undefined, type: string, extra: Extra = {}) => ({
      id: 'q',
      format: base ? 'ldp_vc' : 'jwt_vc_json',
      meta: { type_values: [base ? [base, `${VOCAB}${type}`] : ['VerifiableCredential', type]] },
      ...extra,
    })

    // --- Credentials bound to a wallet key, presented to Credo's verifier
    const verifier = await issuerAgent.modules.openid4vc.verifier.createVerifier()
    const presentToCredo = async (query: any, credentialId: string) => {
      const { authorizationRequest, verificationSession } =
        await issuerAgent.modules.openid4vc.verifier.createAuthorizationRequest({
          verifierId: verifier.verifierId,
          requestSigner: { method: 'did', didUrl: issuer.didUrl },
          responseMode: 'direct_post',
          dcql: { query: { credentials: [query] } },
        })
      const response: any = await holderService.acceptPresentationRequest(request, {
        proofRequestUri: authorizationRequest,
        selectedCredentials: { q: [credentialId] },
      })
      const session = await issuerAgent.modules.openid4vc.verifier.getVerificationSessionById(verificationSession.id)
      return `${response.status} ${session.state} ${session.errorMessage ?? ''}`.trim()
    }

    const didBound = await importIt(await signSdJwt('urn:did', { method: 'did', didUrl: holder.didUrl }), {
      trustedIssuers: [{ method: 'did', issuance: issuer.did }],
      tags: { reference: 'ref-1' },
    })
    assert(didBound.holderBinding.method === 'did' && didBound.holderBinding.id === holder.didUrl, 'SD-JWT: did bound')
    const listed = (await holderService.getSdJwtCredentials(request)) as any[]
    assert(
      listed.some((r) => r.id === didBound.id && r.getTags().reference === 'ref-1'),
      'SD-JWT: listed with its tag',
    )
    let outcome = await presentToCredo(sdQuery('urn:did'), didBound.id)
    assert(outcome === '200 ResponseVerified', `SD-JWT: did bound is presented and verified (${outcome})`)

    const jwkBound = await importIt(await signSdJwt('urn:jwk', jwkOf(holder.verificationMethod)))
    assert(jwkBound.holderBinding.method === 'jwk', 'SD-JWT: jwk bound')
    outcome = await presentToCredo(sdQuery('urn:jwk'), jwkBound.id)
    assert(outcome === '200 ResponseVerified', `SD-JWT: jwk bound is presented and verified (${outcome})`)

    // An SD-JWT VC signed with a certificate that a CA issued
    const issuerUrl = 'https://issuer.example.com'
    const newP256Key = async () =>
      Kms.PublicJwk.fromPublicJwk((await issuerAgent.kms.createKey({ type: { kty: 'EC', crv: 'P-256' } })).publicJwk)
    const [caKey, leafKey] = [await newP256Key(), await newP256Key()]
    const validity = { notBefore: new Date(Date.now() - day), notAfter: new Date(Date.now() + 365 * day) }
    const ca = await issuerAgent.x509.createCertificate({
      authorityKey: caKey,
      issuer: { commonName: 'Smoke CA', countryName: 'IN' },
      validity,
      extensions: { basicConstraints: { ca: true }, subjectKeyIdentifier: { include: true } },
    })
    const leaf = await issuerAgent.x509.createCertificate({
      authorityKey: caKey,
      subjectPublicKey: leafKey,
      issuer: { commonName: 'Smoke CA', countryName: 'IN' },
      subject: { commonName: 'Smoke Issuer', countryName: 'IN' },
      validity,
      extensions: { subjectAlternativeName: { name: [{ type: 'url', value: issuerUrl }] } },
    })
    leaf.publicJwk.keyId = leafKey.keyId
    const x509SdJwt = (
      await issuerAgent.sdJwtVc.sign({
        issuer: { method: 'x5c', x5c: [leaf], issuer: issuerUrl },
        holder: { method: 'did', didUrl: holder.didUrl },
        payload: { vct: 'urn:x509', given_name: 'Alice', family_name: 'Doe' },
        disclosureFrame: { _sd: ['given_name', 'family_name'] },
      })
    ).compact as string
    const untrusted = await importIt(x509SdJwt).then(
      () => undefined,
      (error) => error,
    )
    assert(untrusted?.statusCode === 400, `SD-JWT: x509 without a trusted CA is rejected: ${untrusted?.message}`)
    trustedCertificates = [ca.toString('base64')]
    const x509Bound = await importIt(x509SdJwt)
    assert(x509Bound.holderBinding.id === holder.didUrl, 'SD-JWT: x509 signed, did bound')
    outcome = await presentToCredo(sdQuery('urn:x509'), x509Bound.id)
    assert(outcome === '200 ResponseVerified', `SD-JWT: x509 signed is presented and verified (${outcome})`)

    for (const [index, { name, sign, base }] of w3c.entries()) {
      const imported = await importIt(await sign(`Bound${index}`, holder.did))
      assert(imported.holderBinding.id === holder.did, `${name}: bound`)
      outcome = await presentToCredo(w3cQuery(base, `Bound${index}`), imported.id)
      assert(outcome === '200 ResponseVerified', `${name}: bound is presented and verified (${outcome})`)
    }

    // --- Holder keys other than the DID's Ed25519 authentication key
    const p256Did = (
      await holderAgent.dids.create({
        method: 'key',
        options: { createKey: { type: { kty: 'EC', crv: 'P-256' } } },
      })
    ).didState.did as string
    const p256Bound = await importIt(await signJwt('P256', p256Did))
    outcome = await presentToCredo(w3cQuery(undefined, 'P256'), p256Bound.id)
    assert(outcome === '200 ResponseVerified', `VCDM 1.1 JWT: P-256 bound is presented and verified (${outcome})`)

    // A DID document that defines its keys inline, with a wallet key for `#owned` but not for `#auth`, which signs
    const newHolderKey = () => holderAgent.kms.createKey({ type: { kty: 'OKP', crv: 'Ed25519' } })
    const [authKey, ownedKey] = [await newHolderKey(), await newHolderKey()]
    const webDid = 'did:web:holder.example'
    const inlineMethod = (fragment: string, { publicJwk: { kid: _kid, ...publicKeyJwk } }: any) => ({
      id: `${webDid}#${fragment}`,
      type: 'JsonWebKey2020',
      controller: webDid,
      publicKeyJwk,
    })
    await holderAgent.dids.import({
      did: webDid,
      didDocument: DidDocument.fromJSON({
        '@context': ['https://www.w3.org/ns/did/v1'],
        id: webDid,
        authentication: [inlineMethod('auth', authKey), inlineMethod('owned', ownedKey)],
      }),
      keys: [{ kmsKeyId: ownedKey.keyId, didDocumentRelativeKeyId: '#owned' }],
    })
    const inlineBound = await importIt(
      await signSdJwt('urn:inline', {
        method: 'jwk',
        jwk: Kms.PublicJwk.fromPublicJwk(inlineMethod('owned', ownedKey).publicKeyJwk),
      }),
    )
    assert(inlineBound.holderBinding.method === 'jwk', 'SD-JWT: a key defined under authentication is found')
    outcome = await presentToCredo(sdQuery('urn:inline'), inlineBound.id)
    assert(outcome === '200 ResponseVerified', `SD-JWT: it is presented and verified (${outcome})`)

    // --- Credentials without holder binding, presented to a verifier that does not require it
    let received: any
    app.post('/plain-verifier', express.urlencoded({ extended: true, limit: '1mb' }), (req, res) => {
      received = req.body
      res.json({})
    })
    const presentPlain = async (query: any) => {
      received = undefined
      const uri = `${origin}/plain-verifier`
      const params = new URLSearchParams({
        response_type: 'vp_token',
        response_mode: 'direct_post',
        client_id: `redirect_uri:${uri}`,
        response_uri: uri,
        nonce: uuid(),
        state: 'state-1',
        dcql_query: JSON.stringify({ credentials: [query] }),
        client_metadata: JSON.stringify({
          vp_formats_supported: { 'dc+sd-jwt': { 'sd-jwt_alg_values': ['EdDSA'] }, jwt_vc_json: {}, ldp_vc: {} },
        }),
      })
      const response: any = await holderService.acceptPresentationRequest(request, {
        proofRequestUri: `openid4vp://?${params}`,
      })
      assert(response.status === 200 && received?.state === 'state-1', 'the verifier received the response and state')
      return JSON.parse(received.vp_token).q[0]
    }
    const rejects = async (run: () => Promise<unknown>, pattern: RegExp, message: string) => {
      const error: any = await run().then(
        () => undefined,
        (reason) => reason,
      )
      assert(
        error?.statusCode === 400 && pattern.test(error.message),
        `${message}: ${error?.statusCode} ${error?.message}`,
      )
    }
    const noBinding = { require_cryptographic_holder_binding: false }

    const unbound = await importIt(await signSdJwt('urn:unbound'))
    assert(unbound.holderBinding.method === 'none', 'SD-JWT: unbound')
    const presented = (await presentPlain(sdQuery('urn:unbound', noBinding))) as string
    assert(presented.endsWith('~') && presented.split('~').length === 3, 'SD-JWT: one disclosure and no KB-JWT')
    const checked = await issuerAgent.sdJwtVc.verify({ compactSdJwtVc: presented })
    assert(checked.isValid && checked.sdJwtVc.prettyClaims.given_name === 'Alice', 'SD-JWT: unbound verifies')
    assert(checked.sdJwtVc.prettyClaims.family_name === undefined, 'SD-JWT: the claim not asked for is withheld')
    received = undefined
    await rejects(
      () => presentPlain(sdQuery('urn:unbound')),
      /cannot be satisfied/,
      'SD-JWT: refused if binding is required',
    )
    assert(received === undefined, 'nothing was sent to the verifier')

    for (const [index, { name, sign, base }] of w3c.entries()) {
      const credential = await sign(`Unbound${index}`)
      assert((await importIt(credential)).holderBinding.method === 'none', `${name}: unbound`)
      const token = await presentPlain(w3cQuery(base, `Unbound${index}`, noBinding))
      if (typeof credential === 'string') {
        assert(token === credential, `${name}: the credential itself is sent`)
      } else {
        assert(
          JSON.stringify(token.proof) === JSON.stringify(credential.proof),
          `${name}: the credential itself is sent`,
        )
        assert(!token.verifiableCredential, `${name}: it is not wrapped in a presentation`)
      }
      await rejects(
        () => presentPlain(w3cQuery(base, `Unbound${index}`)),
        /cannot be satisfied/,
        `${name}: refused if binding is required`,
      )
    }

    // --- Rejected imports
    const before =
      (await holderAgent.genericRecords.getAll()).length +
      ((await holderService.getW3cCredentials(request)) as any[]).length
    for (const credentialType of ['w3c-vc', 'sd-jwt-vc', 'mso_mdoc']) {
      const missing: any = await holderService
        .deleteCredential(request, { credentialId: uuid(), credentialType } as any)
        .then(
          () => undefined,
          (error) => error,
        )
      assert(missing?.statusCode === 404, `deleting a missing ${credentialType} credential: ${missing?.message}`)
    }
    const beforeSd = ((await holderService.getSdJwtCredentials(request)) as any[]).length

    const good = await signSdJwt('urn:x', { method: 'did', didUrl: holder.didUrl })
    const [jwt, ...rest] = good.split('~')
    const [head, body, signature] = jwt.split('.')
    const flipped = `${head}.${body}.${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`
    await rejects(() => importIt([flipped, ...rest].join('~')), /verification failed/, 'SD-JWT: tampered')
    await rejects(() => importIt(`${good}a.b.c`), /key binding JWT/, 'SD-JWT: with a KB-JWT')
    const past = Math.floor(Date.now() / 1000) - 3600
    await rejects(
      async () => importIt(await signSdJwt('urn:x', undefined, { exp: past })),
      /verification failed/,
      'SD-JWT: expired',
    )
    await rejects(
      async () => importIt(await signSdJwt('urn:x', { method: 'did', didUrl: stranger.didUrl })),
      /not in this wallet/,
      'SD-JWT: did of another wallet',
    )
    await rejects(
      async () => importIt(await signSdJwt('urn:x', jwkOf(stranger.verificationMethod))),
      /not in this wallet/,
      'SD-JWT: key of another wallet',
    )
    await rejects(
      () => importIt(good, { trustedIssuers: null }),
      /"trustedIssuers" must be/,
      'SD-JWT: trustedIssuers is null',
    )
    const otherIssuer = { trustedIssuers: [{ method: 'did', issuance: holder.did }] }
    await rejects(() => importIt(good, otherIssuer), /not trusted/, 'SD-JWT: untrusted issuer')
    const issuerKeys = (await issuerAgent.dids.resolveCreatedDidDocumentWithKeys(issuer.did)).keys
    for (const vct of [5, { a: 1 }, ['a', 'b'], '']) {
      // Credo refuses to sign these, so the JWT is signed directly
      const jws = await issuerAgent.dependencyManager.resolve(JwsService).createJwsCompact(issuerAgent.context, {
        payload: new JwtPayload({ iss: issuer.did, additionalClaims: { vct } }),
        keyId: issuerKeys?.[0]?.kmsKeyId ?? getPublicJwkFromVerificationMethod(issuer.verificationMethod).legacyKeyId,
        protectedHeaderOptions: { typ: 'dc+sd-jwt', alg: 'EdDSA', kid: issuer.didUrl },
      })
      await rejects(() => importIt(`${jws}~`), /'vct' must be/, `SD-JWT: vct ${JSON.stringify(vct)}`)
    }
    await rejects(() => importIt('o2d2ZXJzaW9u'), /must be a compact SD-JWT/, 'an mdoc')
    await rejects(() => importIt('a.b.c'), /verification failed/, 'JWT: cannot be decoded')
    const jwtVc = await signJwt('X', holder.did)
    const unsigned = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${jwtVc.split('.')[1]}.AA`
    await rejects(() => importIt(unsigned), /verification failed/, 'JWT: alg none')
    await rejects(
      () => importIt(editJwt(jwtVc, (claims) => delete claims.vc)),
      /valid 'vc' claim/,
      'JWT: not a credential',
    )
    await rejects(
      async () => importIt(await signJwt('X', holder.did, { expirationDate: iso(-day) })),
      /expired/,
      'JWT: the reason is reported',
    )
    const v2Jwt = await issuerAgent.w3cV2Credentials.signCredential({
      format: ClaimFormat.JwtW3cVc,
      alg: 'EdDSA',
      credential: JsonTransformer.fromJSON({ ...v2Body('X', holder.did), '@context': [V2] }, W3cV2Credential),
      verificationMethod: issuer.didUrl,
    })
    await rejects(() => importIt(v2Jwt.encoded), /vc\+jwt\) are not supported/, 'JWT: VCDM 2.0')
    await rejects(() => importIt({ hello: 'world' }), /verification failed/, 'not a credential')

    const bits = new Uint8Array(16384)
    bits[0] = 0b01000000 // index 1 is revoked
    const list = await signV2Credential(issuerAgent.context, {
      credential: {
        '@context': [V2],
        id: `${origin}/status/1`,
        type: ['VerifiableCredential', 'BitstringStatusListCredential'],
        issuer: issuer.did,
        validFrom: iso(-day),
        credentialSubject: {
          id: `${origin}/status/1#list`,
          type: 'BitstringStatusList',
          statusPurpose: 'revocation',
          encodedList: encodeBitstring(bits),
        },
      },
      verificationMethod: issuer.didUrl,
    })
    app.get('/status/1', (_req, res) => void res.json(list))
    const status = (index: string) => ({
      credentialStatus: {
        id: `${origin}/status/1#${index}`,
        type: 'BitstringStatusListEntry',
        statusPurpose: 'revocation',
        statusListIndex: index,
        statusListCredential: `${origin}/status/1`,
      },
    })

    for (const { name, sign, base, end } of w3c) {
      const valid = await sign('X', holder.did)
      await rejects(
        () =>
          importIt(
            typeof valid === 'string'
              ? editJwt(valid, (claims) => (claims.vc.credentialSubject.name = 'Mallory'))
              : { ...valid, credentialSubject: { id: holder.did, name: 'Mallory' } },
          ),
        /verification failed/,
        `${name}: tampered`,
      )
      await rejects(
        async () => importIt(await sign('X', holder.did, { [end]: iso(-day) })),
        /verification failed/,
        `${name}: expired`,
      )
      const start = end === 'expirationDate' ? 'issuanceDate' : 'validFrom'
      await rejects(
        async () => importIt(await sign('X', holder.did, { [start]: iso(day) })),
        /verification failed/,
        `${name}: not valid yet`,
      )
      await rejects(async () => importIt(await sign('X', stranger.did)), /not in this wallet/, `${name}: other holder`)
      await rejects(
        async () => importIt(await sign('X', 'urn:uuid:1')),
        /is not a DID/,
        `${name}: subject is not a DID`,
      )
      await rejects(
        async () => importIt(await sign('X', `${webDid}#owned`)),
        /not in this wallet/,
        `${name}: the authentication key that signs is missing`,
      )
      if (base) {
        await rejects(async () => importIt(await sign('X', p256Did)), /not an Ed25519 key/, `${name}: P-256 holder`)
      }
      await rejects(async () => importIt(await sign('X', holder.did, status('1'))), /revoked/, `${name}: revoked`)
      const { credentialStatus } = status('1')
      await rejects(
        async () =>
          importIt(await sign('X', holder.did, { credentialStatus: { ...credentialStatus, type: 'OtherStatus' } })),
        /not (currently )?supported/,
        `${name}: unknown status type`,
      )
      if (name.startsWith('VCDM 2.0')) {
        const mixed = [status('2').credentialStatus, { ...status('3').credentialStatus, type: 'OtherStatus' }]
        await rejects(
          async () => importIt(await sign('X', holder.did, { credentialStatus: mixed })),
          /not supported/,
          `${name}: a second status entry of an unknown type`,
        )
        await rejects(
          async () => importIt(await sign('X', holder.did, { validFrom: '2024-02-30T00:00:00Z' })),
          /is not a valid date/,
          `${name}: a date that does not exist`,
        )
        await rejects(
          async () => importIt(await sign('X', holder.did, { validFrom: iso(9000), validUntil: iso(-9000) })),
          /verification failed/,
          `${name}: a reversed validity period`,
        )
      }
      await rejects(() => importIt(valid, otherIssuer), /trusted|not supported/, `${name}: untrusted issuer`)

      // The verify endpoint must agree with the import on what is not valid
      const isValid = async (credential: JsonObject | string) =>
        (await verifyW3cCredential(holderAgent, { credential })).isValid as boolean
      const otherStatus = { credentialStatus: { ...credentialStatus, type: 'OtherStatus' } }
      assert(await isValid(valid), `${name}: verify accepts a valid credential`)
      assert(!(await isValid(await sign('X', holder.did, { [end]: iso(-day) }))), `${name}: verify refuses expired`)
      assert(
        !(await isValid(await sign('X', holder.did, { [start]: iso(day) }))),
        `${name}: verify refuses not yet valid`,
      )
      assert(!(await isValid(await sign('X', holder.did, otherStatus))), `${name}: verify refuses unknown status type`)
    }
    const after =
      (await holderAgent.genericRecords.getAll()).length +
      ((await holderService.getW3cCredentials(request)) as any[]).length
    assert(before === after, 'no rejected W3C credential was stored')
    assert(
      beforeSd === ((await holderService.getSdJwtCredentials(request)) as any[]).length,
      'no rejected SD-JWT was stored',
    )

    for (const { name, sign } of w3c) {
      const notRevoked = await importIt(await sign('X', holder.did, status('2')))
      assert(notRevoked.id, `${name}: a credential that is not revoked is imported`)
    }
    console.log('\nALL IMPORT CHECKS PASSED')
  } finally {
    server.closeAllConnections()
    server.close()
    await Promise.all([issuerAgent.shutdown(), holderAgent.shutdown()])
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  },
)
