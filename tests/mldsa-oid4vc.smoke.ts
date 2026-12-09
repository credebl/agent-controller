/**
 * PQC PREVIEW: OID4VCI issuance and OID4VP presentation of an SD-JWT VC signed with ML-DSA, in process.
 *
 *   bun run test:mldsa-oid4vc
 *
 * The issuer uses the controller's own credential mapper (`getMixedCredentialRequestToCredentialMapper`) with an
 * ML-DSA-65 `did:key` issuer created through `DidController`. The holder uses the controller's binding resolver
 * (`getCredentialBindingResolver`) to bind the credential to a fresh ML-DSA-44 `did:jwk`, so the key binding proof and
 * the KB-JWT of the presentation are ML-DSA too. Needs `PQC_PREVIEW_ENABLED=true` (set below) and Node 24.7+.
 */
import { AskarModule } from '@credo-ts/askar'
import {
  Agent,
  ConsoleLogger,
  DidsModule,
  JwkDidRegistrar,
  JwkDidResolver,
  KeyDidRegistrar,
  KeyDidResolver,
  LogLevel,
  SdJwtVcModule,
  TypedArrayEncoder,
} from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { OpenId4VcModule, OpenId4VciCredentialFormatProfile } from '@credo-ts/openid4vc'
import { askar } from '@openwallet-foundation/askar-nodejs'
import express from 'express'
import 'reflect-metadata'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { container } from 'tsyringe'

process.env.PQC_PREVIEW_ENABLED = 'true'

import { DidController } from '../src/controllers/did/DidController'
import { getCredentialBindingResolver } from '../src/controllers/openid4vc/holder/credentialBindingResolver'
import { NodeKmsModule } from '../src/utils/kms/nodeKms'
import { PQC_PREVIEW_DISABLED_MESSAGE } from '../src/utils/pqcPreview'
import { getMixedCredentialRequestToCredentialMapper } from '../src/utils/oid4vc-agent'
import { assert, uuid } from './smokeTestHelpers'

const PORT = Number(process.env.MLDSA_OID4VC_PORT ?? 4791)
const BASE = `http://localhost:${PORT}`
const VCT = 'https://example.com/vct/pqc-preview'

function decodeJson(part: string) {
  return JSON.parse(TypedArrayEncoder.toUtf8String(TypedArrayEncoder.fromBase64Url(part)))
}

function baseModules(name: string) {
  return {
    askar: new AskarModule({
      askar,
      store: { id: `${name}-${uuid()}`, key: `${name}-key`, database: { type: 'sqlite', config: { inMemory: true } } },
    }),
    nodeKms: new NodeKmsModule(),
    sdJwtVc: new SdJwtVcModule(),
    dids: new DidsModule({
      registrars: [new JwkDidRegistrar(), new KeyDidRegistrar()],
      resolvers: [new JwkDidResolver(), new KeyDidResolver()],
    }),
  }
}

async function main(): Promise<void> {
  // Local test server over http; production issuers must use https.
  const { setGlobalConfig } = await import('@openid4vc/utils')
  setGlobalConfig({ allowInsecureUrls: true })
  const app = express()
  const issuer = new Agent({
    config: { label: 'pqc-issuer', logger: new ConsoleLogger(process.env.SMOKE_DEBUG ? LogLevel.debug : LogLevel.off) },
    dependencies: agentDependencies,
    modules: {
      ...baseModules('pqc-issuer'),
      openid4vc: new OpenId4VcModule({
        app,
        issuer: {
          baseUrl: `${BASE}/oid4vci`,
          credentialRequestToCredentialMapper: (...args) => getMixedCredentialRequestToCredentialMapper()(...args),
        },
        verifier: { baseUrl: `${BASE}/oid4vp` },
      }),
    },
  })
  const holder = new Agent({
    config: { label: 'pqc-holder', logger: new ConsoleLogger(LogLevel.off) },
    dependencies: agentDependencies,
    modules: { ...baseModules('pqc-holder'), openid4vc: new OpenId4VcModule({}) },
  })
  await issuer.initialize()
  await holder.initialize()
  const server: Server = createServer(app)
  await new Promise<void>((resolve) => server.listen(PORT, resolve))

  try {
    console.log('\n[1] REST DID creation: did:key with keyType ml-dsa-65 (random) and ml-dsa-44 (32 byte seed)')
    // DidController reads its logger from the root Agent in the tsyringe container, like the running server.
    container.registerInstance(Agent, issuer)
    const didController = new DidController()
    process.env.PQC_PREVIEW_ENABLED = 'false'
    let flagOffMessage = ''
    try {
      await didController.handleKey(issuer as never, { method: 'key', keyType: 'ml-dsa-65' })
    } catch (error) {
      flagOffMessage = (error as Error).message
    }
    assert(flagOffMessage === PQC_PREVIEW_DISABLED_MESSAGE, 'with the preview off the REST layer refuses ml-dsa-65')
    process.env.PQC_PREVIEW_ENABLED = 'true'
    const keyDid = await didController.handleKey(issuer as never, { method: 'key', keyType: 'ml-dsa-65' })
    assert(keyDid.did.startsWith('did:key:u'), `did:key created through DidController (${keyDid.did.length} chars)`)
    const seedDid1 = await didController.handleKey(issuer as never, {
      method: 'key',
      keyType: 'ml-dsa-44',
      seed: '00000000000000000000000000pqcpre',
    })
    const seedDid2 = await didController.handleKey(issuer as never, {
      method: 'key',
      keyType: 'ml-dsa-44',
      seed: '00000000000000000000000000pqcpre',
    })
    assert(seedDid1.did === seedDid2.did, 'a seeded ML-DSA did:key is deterministic')
    let shortSeedRefused = false
    try {
      await didController.handleKey(issuer as never, { method: 'key', keyType: 'ml-dsa-44', seed: 'too-short' })
    } catch (error) {
      shortSeedRefused = /32 bytes/.test((error as Error).message)
    }
    assert(shortSeedRefused, 'a seed that is not 32 bytes is refused with a clear message')

    const webDid = await didController.handleWeb(issuer as never, {
      method: 'web',
      domain: 'pqc.example.com',
      keyType: 'ml-dsa-65',
      seed: '0000000000000000000000000pqcweb1',
    })
    const webVm = webDid.didDocument.verificationMethod?.[0]
    assert(
      webVm?.type === 'JsonWebKey2020' && (webVm.publicKeyJwk as { kty?: string })?.kty === 'AKP',
      'did:web with keyType ml-dsa-65 publishes a JsonWebKey2020 AKP key',
    )

    console.log('\n[1b] import an existing ML-DSA-65 key (AKP private JWK) for did:key and did:web')
    process.env.ALLOW_PLAINTEXT_KEY_IMPORT = 'true'
    const imported = generateKeyPairSync('ml-dsa-65' as never) as unknown as { privateKey: KeyObject }
    const importedJwk = imported.privateKey.export({ format: 'jwk' }) as Record<string, unknown>
    const importedKeyDid = await didController.handleKey(issuer as never, { method: 'key', privateKeyJwk: importedJwk })
    assert(importedKeyDid.did.startsWith('did:key:u'), 'did:key from an imported ML-DSA key')
    const importedWebDid = await didController.handleWeb(issuer as never, {
      method: 'web',
      domain: 'imported.pqc.example.com',
      privateKeyJwk: importedJwk,
    })
    const importedWebVm = importedWebDid.didDocument.verificationMethod?.[0]
    assert(
      (importedWebVm?.publicKeyJwk as { pub?: string } | undefined)?.pub === importedJwk.pub,
      'did:web from the imported key publishes its public key',
    )
    const importedSdJwt = await issuer.sdJwtVc.sign({
      // did:web would need an https resolver; the same imported key also backs the did:key
      issuer: {
        method: 'did',
        didUrl: (await issuer.dids.resolveDidDocument(importedKeyDid.did)).verificationMethod![0].id,
      },
      payload: { vct: VCT, given_name: 'Alice' },
    })
    const importedVerify = await issuer.sdJwtVc.verify({ compactSdJwtVc: importedSdJwt.compact })
    if (!importedVerify.isValid) console.log('  verify:', String((importedVerify as { error?: unknown }).error))
    assert(importedVerify.isValid, 'the imported key signs a verifiable SD-JWT VC')
    delete process.env.ALLOW_PLAINTEXT_KEY_IMPORT

    console.log('\n[2] issuer metadata offers ML-DSA')
    await issuer.modules.openid4vc.issuer.createIssuer({
      issuerId: 'pqc-issuer',
      credentialConfigurationsSupported: {
        PqcSdJwt: {
          format: OpenId4VciCredentialFormatProfile.SdJwtDc,
          vct: VCT,
          credential_signing_alg_values_supported: ['ML-DSA-65'],
          cryptographic_binding_methods_supported: ['did:jwk', 'did:key', 'jwk'],
          proof_types_supported: { jwt: { proof_signing_alg_values_supported: ['ML-DSA-44', 'ES256'] } },
        },
      },
    } as never)
    const metadata = await holder.modules.openid4vc.holder.resolveIssuerMetadata(`${BASE}/oid4vci/pqc-issuer`)
    const advertised = metadata.knownCredentialConfigurations.PqcSdJwt as {
      credential_signing_alg_values_supported?: string[]
    }
    assert(
      advertised.credential_signing_alg_values_supported?.[0] === 'ML-DSA-65',
      'issuer metadata advertises ML-DSA-65',
    )

    console.log('\n[3] OID4VCI pre-authorized issuance, holder binds to a fresh ML-DSA-44 did:jwk')
    const { credentialOffer } = await issuer.modules.openid4vc.issuer.createCredentialOffer({
      issuerId: 'pqc-issuer',
      credentialConfigurationIds: ['PqcSdJwt'],
      preAuthorizedCodeFlowConfig: {},
      issuanceMetadata: {
        credentials: [
          {
            credentialSupportedId: 'PqcSdJwt',
            signerOptions: { method: 'did', did: keyDid.did },
            payload: { vct: VCT, given_name: 'Alice', family_name: 'Example' },
            disclosureFrame: { _sd: ['given_name', 'family_name'] },
          },
        ],
      },
    } as never)
    const resolvedOffer = await holder.modules.openid4vc.holder.resolveCredentialOffer(credentialOffer)
    const token = await holder.modules.openid4vc.holder.requestToken({ resolvedCredentialOffer: resolvedOffer })
    const response = await holder.modules.openid4vc.holder.requestCredentials({
      resolvedCredentialOffer: resolvedOffer,
      credentialConfigurationIds: ['PqcSdJwt'],
      credentialBindingResolver: getCredentialBindingResolver({
        requestBatch: false,
        didMethod: 'did:jwk',
        signatureAlgorithm: 'ML-DSA-44',
      }),
      allowedProofOfPossessionSignatureAlgorithms: ['ML-DSA-44' as never],
      ...token,
    })
    const record = response.credentials[0].record as { firstCredential: { compact: string } }
    const compact = record.firstCredential.compact
    const header = decodeJson(compact.split('.')[0])
    const payload = decodeJson(compact.split('.')[1])
    assert(header.alg === 'ML-DSA-65', `issued SD-JWT VC is signed with ML-DSA-65 (${compact.length} chars)`)
    assert(payload.iss === keyDid.did, 'issuer is the ML-DSA did:key')
    const holderJwk = decodeJson((payload.cnf.kid as string).replace(/^did:jwk:/, '').split('#')[0])
    assert(holderJwk.kty === 'AKP' && holderJwk.alg === 'ML-DSA-44', 'credential is bound to an ML-DSA-44 holder key')
    const storedCredential = await holder.sdJwtVc.verify({ compactSdJwtVc: compact })
    assert(storedCredential.isValid, 'holder verifies the received credential')
    await holder.sdJwtVc.store({ record: response.credentials[0].record as never })

    console.log('\n[4] OID4VP (DCQL): holder presents with an ML-DSA-44 KB-JWT, verifier checks it')
    const verifier = await issuer.modules.openid4vc.verifier.createVerifier({ verifierId: 'pqc-verifier' } as never)
    const { authorizationRequest, verificationSession } =
      await issuer.modules.openid4vc.verifier.createAuthorizationRequest({
        verifierId: verifier.verifierId,
        requestSigner: { method: 'none' },
        responseMode: 'direct_post.jwt',
        dcql: {
          query: {
            credentials: [
              { id: 'pqc', format: 'dc+sd-jwt', meta: { vct_values: [VCT] }, claims: [{ path: ['given_name'] }] },
            ],
          },
        },
      } as never)
    const resolvedRequest =
      await holder.modules.openid4vc.holder.resolveOpenId4VpAuthorizationRequest(authorizationRequest)
    assert(Boolean(resolvedRequest.dcql?.queryResult.can_be_satisfied), 'the stored ML-DSA credential satisfies DCQL')
    const selected = holder.modules.openid4vc.holder.selectCredentialsForDcqlRequest(resolvedRequest.dcql!.queryResult)
    const submission = await holder.modules.openid4vc.holder.acceptOpenId4VpAuthorizationRequest({
      authorizationRequestPayload: resolvedRequest.authorizationRequestPayload,
      dcql: { credentials: selected },
    })
    assert(submission.serverResponse?.status === 200, 'verifier accepted the presentation')
    const session = await issuer.modules.openid4vc.verifier.getVerificationSessionById(verificationSession.id)
    assert(session.state === 'ResponseVerified', `verification session state is ${session.state}`)
    const verified = await issuer.modules.openid4vc.verifier.getVerifiedAuthorizationResponse(verificationSession.id)
    const presentation = verified.dcql?.presentations.pqc?.[0] as { compact?: string } | undefined
    const kbJwt = presentation?.compact?.split('~').pop() ?? ''
    assert(decodeJson(kbJwt.split('.')[0]).alg === 'ML-DSA-44', 'the presentation KB-JWT is signed with ML-DSA-44')

    console.log('\nAll ML-DSA OID4VCI / OID4VP preview checks passed')
  } finally {
    server.close()
    await holder.shutdown()
    await issuer.shutdown()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
