jest.mock('@credo-ts/core', () => ({
  parseDid: (didUrl: string) => {
    if (!/^did:[a-z0-9]+:.+/.test(didUrl)) throw new Error(`Error parsing did '${didUrl}'`)
    return { did: didUrl.split('#')[0], didUrl }
  },
  SdJwtVcRecord: class {},
  SdJwtVcRepository: class {},
  W3cCredentialRecord: class {},
  W3cCredentialRepository: class {},
  W3cV2CredentialRecord: class {},
  W3cV2CredentialRepository: class {},
}))

import { recordedIssuerTrust, recordIssuerTrustDecision, runInHolderReceiptContext } from '../holderReceiptContext'
import {
  acceptCredentialExchangeIssuerTrust,
  annotateRecordsFromReceipt,
  getCredentialExchangeIssuerTrust,
  getCredentialIssuerDid,
  getIssuerTrust,
  getIssuerTrustSummary,
  isCredentialBlockedForPresentation,
  isIssuerTrustAccepted,
  isIssuerTrustPending,
  markIssuerTrustAccepted,
  tagIssuerTrust,
} from '../issuerTrust'

const ISSUER = 'did:web:issuer.example.com'

class TestRecord {
  public constructor(public tags: Record<string, string> = {}) {}
  public getTags() {
    return this.tags
  }
  public setTags(tags: Record<string, string>) {
    this.tags = { ...this.tags, ...tags }
  }
}

describe('issuer trust tags', () => {
  it('records the state and accepts trusted issuers automatically', () => {
    const trusted = new TestRecord()
    tagIssuerTrust(trusted, 'trusted')
    expect(getIssuerTrust(trusted)).toBe('trusted')
    expect(isIssuerTrustAccepted(trusted)).toBe(true)
    expect(isIssuerTrustPending(trusted)).toBe(false)

    const untrusted = new TestRecord()
    tagIssuerTrust(untrusted, 'untrusted')
    expect(getIssuerTrust(untrusted)).toBe('untrusted')
    expect(isIssuerTrustAccepted(untrusted)).toBe(false)
    expect(isIssuerTrustPending(untrusted)).toBe(true)
    expect(isCredentialBlockedForPresentation(untrusted)).toBe(true)
  })

  it('accepts an untrusted credential and unblocks it', () => {
    const record = new TestRecord()
    tagIssuerTrust(record, 'unknown')
    markIssuerTrustAccepted(record)
    expect(isIssuerTrustPending(record)).toBe(false)
    expect(isCredentialBlockedForPresentation(record)).toBe(false)
  })

  it('leaves formatted bindings untouched', () => {
    const record = new TestRecord({ issuerTrust: 'untrusted' })
    expect(isIssuerTrustPending({ ...record })).toBe(true)
  })
})

describe('getCredentialIssuerDid', () => {
  it('reads W3C 1.1 issuer ids', () => {
    expect(getCredentialIssuerDid({ firstCredential: { issuerId: ISSUER } })).toBe(ISSUER)
  })

  it('reads SD-JWT and W3C 2.0 issuer objects', () => {
    expect(getCredentialIssuerDid({ firstCredential: { issuer: { method: 'did', didUrl: `${ISSUER}#key-1` } } })).toBe(
      ISSUER,
    )
    expect(getCredentialIssuerDid({ firstCredential: { resolvedCredential: { issuer: ISSUER } } })).toBe(ISSUER)
  })

  it('reads VCDM 2.0 generic records', () => {
    expect(getCredentialIssuerDid({ content: { credentials: [{ issuer: { id: ISSUER } }] } })).toBe(ISSUER)
  })

  it('returns undefined for X.509 and mdoc records', () => {
    expect(getCredentialIssuerDid({ firstCredential: { issuer: { method: 'x5c' } } })).toBeUndefined()
    expect(getCredentialIssuerDid({ firstCredential: { docType: 'mdl' } })).toBeUndefined()
  })
})

describe('annotateRecordsFromReceipt', () => {
  it('tags each record with the decision the hook recorded', async () => {
    const trusted = new TestRecord()
    const untrusted = new TestRecord()
    const unrecorded = new TestRecord()

    await runInHolderReceiptContext(async () => {
      recordIssuerTrustDecision(ISSUER, 'trusted')
      recordIssuerTrustDecision('did:key:z6MkUntrusted', 'untrusted')
      expect(recordedIssuerTrust(ISSUER)).toBe('trusted')

      annotateRecordsFromReceipt([
        { ...trusted, firstCredential: { issuerId: ISSUER }, setTags: trusted.setTags.bind(trusted) },
        {
          ...untrusted,
          firstCredential: { issuerId: 'did:key:z6MkUntrusted' },
          setTags: untrusted.setTags.bind(untrusted),
        },
        {
          ...unrecorded,
          firstCredential: { issuerId: 'did:key:z6MkOther' },
          setTags: unrecorded.setTags.bind(unrecorded),
        },
      ])
    })

    expect(getIssuerTrust(trusted)).toBe('trusted')
    expect(getIssuerTrust(untrusted)).toBe('untrusted')
    expect(getIssuerTrust(unrecorded)).toBeUndefined()
  })
})

describe('getIssuerTrustSummary', () => {
  it('describes pending, accepted and trusted credentials', () => {
    const pending = new TestRecord()
    tagIssuerTrust(pending, 'untrusted')
    expect(getIssuerTrustSummary(pending)).toEqual({
      issuerTrust: 'untrusted',
      issuerTrustAccepted: false,
      issuerTrustPending: true,
    })

    markIssuerTrustAccepted(pending)
    expect(getIssuerTrustSummary(pending)).toEqual({
      issuerTrust: 'untrusted',
      issuerTrustAccepted: true,
      issuerTrustPending: false,
    })

    const trusted = new TestRecord()
    tagIssuerTrust(trusted, 'trusted')
    expect(getIssuerTrustSummary(trusted)).toEqual({
      issuerTrust: 'trusted',
      issuerTrustAccepted: true,
      issuerTrustPending: false,
    })

    expect(getIssuerTrustSummary(new TestRecord())).toBeUndefined()
  })
})

describe('credential exchange trust', () => {
  const contextWith = (records: Record<string, unknown>) =>
    ({
      dependencyManager: {
        resolve: () => ({ findById: async (_context: unknown, id: string) => records[id] ?? null, update: jest.fn() }),
      },
    }) as never

  it('reports the trust state of the exchange credentials', async () => {
    const record = new TestRecord()
    tagIssuerTrust(record, 'untrusted')
    const summary = await getCredentialExchangeIssuerTrust(contextWith({ credential1: record }), {
      credentials: [{ credentialRecordId: 'missing' }, { credentialRecordId: 'credential1' }],
    })
    expect(summary).toEqual({ issuerTrust: 'untrusted', issuerTrustAccepted: false, issuerTrustPending: true })
  })

  it('returns undefined when no stored credential has a trust state', async () => {
    const summary = await getCredentialExchangeIssuerTrust(contextWith({}), {
      credentials: [{ credentialRecordId: 'missing' }],
    })
    expect(summary).toBeUndefined()
  })

  it('accepts every pending credential in the exchange', async () => {
    const record = new TestRecord()
    tagIssuerTrust(record, 'unknown')
    const summary = await acceptCredentialExchangeIssuerTrust(contextWith({ credential1: record }), {
      credentials: [{ credentialRecordId: 'credential1' }],
    })
    expect(summary).toEqual({ issuerTrust: 'unknown', issuerTrustAccepted: true, issuerTrustPending: false })
    expect(isIssuerTrustPending(record)).toBe(false)
  })
})
