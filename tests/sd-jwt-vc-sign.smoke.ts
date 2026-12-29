/**
 * Signs real SD-JWT VCs through `signSdJwtVcCredential` and checks them with `verifySdJwtVcCredential`.
 * Run directly (`bun test` cannot load Credo):
 *
 *   bun run test:sd-jwt-sign
 */

import { signSdJwtVcCredential } from '../src/utils/sdJwtVcSigner'
import { verifySdJwtVcCredential } from '../src/utils/sdJwtVcVerifier'
import { assert, createSmokeAgent, uuid } from './smokeTestHelpers'

async function main(): Promise<void> {
  const agent = createSmokeAgent({
    label: 'sd-jwt-sign-smoke',
    storeId: `sd-jwt-sign-${uuid()}`,
    storeKey: 'sd-jwt-sign-smoke-key',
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
    const now = Math.floor(Date.now() / 1000)
    const sign = (input: any) =>
      signSdJwtVcCredential(agent.context, agent.sdJwtVc, { verificationMethod: issuer.didUrl, ...input })
    const verify = (input: any) => verifySdJwtVcCredential(agent.context, agent.sdJwtVc, input)

    const payload = {
      vct: 'DTD-Invoice-1.0.0',
      nbf: now - 60,
      exp: now + 3600,
      invoiceNumber: 'INV-1',
      amount: 1000,
      buyer: { name: 'Acme', city: 'Pune' },
    }
    const disclosureFrame = { _sd: ['invoiceNumber', 'amount'], buyer: { _sd: ['name', 'city'] } }

    const { credential } = await sign({ payload, disclosureFrame })
    assert(credential.endsWith('~') && credential.split('~').length === 6, 'compact SD-JWT VC has four disclosures')
    const jwtPayload = JSON.parse(Buffer.from(credential.split('.')[1], 'base64url').toString())
    assert(jwtPayload.invoiceNumber === undefined && jwtPayload.buyer.name === undefined, 'hidden claims are digests')
    assert(jwtPayload.iss === issuer.did && Number.isInteger(jwtPayload.iat), 'iss is the signing DID, iat is set')
    assert(jwtPayload.cnf === undefined, 'no key binding without a holder')

    const valid = await verify({ credential, trustedIssuers: [{ method: 'did', issuance: issuer.did }] })
    assert(valid.verified, `signed credential verifies (${valid.error})`)
    assert(
      valid.claims?.amount === 1000 && (valid.claims?.buyer as any)?.city === 'Pune',
      'all claims are disclosed to the receiver',
    )

    // Withholding one claim keeps the rest verifiable
    const [jwt, ...disclosures] = credential.split('~')
    const withoutAmount = disclosures.filter(
      (item) => !item || JSON.parse(Buffer.from(item, 'base64url').toString())[1] !== 'amount',
    )
    const partial = await verify({ credential: [jwt, ...withoutAmount].join('~') })
    assert(
      partial.verified && partial.claims?.amount === undefined && partial.claims?.invoiceNumber === 'INV-1',
      'a claim can be withheld',
    )

    const open = await sign({ payload })
    assert(open.credential.split('~').length === 2, 'without a disclosure frame every claim is always visible')

    const expired = await sign({ payload: { ...payload, nbf: now - 7200, exp: now - 3600 } })
    assert(!(await verify({ credential: expired.credential })).verified, 'an expired credential fails verification')

    const bound = await sign({ payload, disclosureFrame, holder: { method: 'did', didUrl: holder.didUrl } })
    const keyBinding = { audience: 'https://verifier.example.com', nonce: 'nonce-1' }
    const presented = await agent.sdJwtVc.present({
      sdJwtVc: bound.credential,
      presentationFrame: { invoiceNumber: true },
      verifierMetadata: { ...keyBinding, issuedAt: now },
    })
    const presentation = await verify({ credential: presented, keyBinding })
    assert(presentation.keyBinding.verified, `the bound holder can present it (${presentation.error})`)

    const foreign = await sign({
      verificationMethod:
        'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH#z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH',
      payload,
    }).then(
      () => 'signed',
      (error: Error) => error.message,
    )
    assert(foreign !== 'signed', `a DID this agent does not own cannot sign: ${foreign}`)

    console.log('\nAll SD-JWT VC signing checks passed')
  } finally {
    await agent.shutdown()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
