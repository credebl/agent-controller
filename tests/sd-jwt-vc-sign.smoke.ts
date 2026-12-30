/**
 * Signs real SD-JWT VCs through `signSdJwtVcCredential` and checks them with `verifySdJwtVcCredential`.
 * Run directly (`bun test` cannot load Credo):
 *
 *   bun run test:sd-jwt-sign
 */

import { BadRequestError } from '../src/errors/errors'
import { signSdJwtVcCredential } from '../src/utils/sdJwtVcSigner'
import { verifySdJwtVcCredential } from '../src/utils/sdJwtVcVerifier'
import { assert, createKeyDid, createSmokeAgent, uuid } from './smokeTestHelpers'

async function main(): Promise<void> {
  const agent = createSmokeAgent({
    label: 'sd-jwt-sign-smoke',
    storeId: `sd-jwt-sign-${uuid()}`,
    storeKey: 'sd-jwt-sign-smoke-key',
  })
  await agent.initialize()

  try {
    const issuer = await createKeyDid(agent)
    const holder = await createKeyDid(agent)
    const now = Math.floor(Date.now() / 1000)
    const sign = (input: any) =>
      signSdJwtVcCredential(agent.context, agent, { verificationMethod: issuer.didUrl, ...input })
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
    const { cnf } = JSON.parse(Buffer.from(bound.credential.split('.')[1], 'base64url').toString())
    assert(cnf?.kid === holder.didUrl, `cnf names the requested holder key (${JSON.stringify(cnf)})`)
    const keyBinding = { audience: 'https://verifier.example.com', nonce: 'nonce-1' }
    const presented = await agent.sdJwtVc.present({
      sdJwtVc: bound.credential,
      presentationFrame: { invoiceNumber: true },
      verifierMetadata: { ...keyBinding, issuedAt: now },
    })
    const presentation = await verify({ credential: presented, keyBinding })
    assert(presentation.keyBinding.verified, `the bound holder can present it (${presentation.error})`)

    const hiddenIat = await sign({ payload, disclosureFrame: { _sd: ['iat'] } })
    assert(
      (await verify({ credential: hiddenIat.credential })).verified,
      'the iat that is set by default can be hidden',
    )

    const refusal = (input: any) =>
      sign({ payload, ...input }).then(
        () => undefined,
        (error: Error) => error,
      )
    const status = { status_list: { uri: 'https://status.example.com/1', idx: 1 } }
    for (const [name, input] of [
      [
        'hiding the status list',
        { payload: { ...payload, status }, disclosureFrame: { status: { _sd: ['status_list'] } } },
      ],
      ['an unknown signing key', { verificationMethod: `${issuer.did}#unknown` }],
      ['an unknown holder key', { holder: { method: 'did', didUrl: `${holder.did}#unknown` } }],
      ['a holder DID that cannot be resolved', { holder: { method: 'did', didUrl: 'did:unknown:abc#key-1' } }],
    ] as const) {
      const error = await refusal(input)
      assert(error instanceof BadRequestError, `${name} is a bad request (${error?.message})`)
    }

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
