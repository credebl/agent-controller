import { createHash } from 'node:crypto'

import { CREDENTIALS_V2_CONTEXT_URL, STATUS_V1_CONTEXT_URL } from '../src/vc-jsonld/constants'
import { getDraftInlineContext, getInlineContext } from '../src/vc-jsonld/contexts'

describe('getInlineContext', () => {
  it('returns the VCDM 2.0 context exactly as the W3C publishes it', () => {
    // Digest of the JSON at https://www.w3.org/ns/credentials/v2 without whitespace.
    const content = JSON.stringify(getInlineContext(CREDENTIALS_V2_CONTEXT_URL))
    expect(createHash('sha256').update(content).digest('hex')).toBe(
      'bf6fd611e6773d58f649459a45dbbb81f94e8cfd058a756644cd5a4a882c4050',
    )
  })

  it('keeps the draft VCDM 2.0 context apart from the published one', () => {
    const [draft, published] = [getDraftInlineContext, getInlineContext].map(
      (get) => (get(CREDENTIALS_V2_CONTEXT_URL) as { '@context': Record<string, any> })['@context'],
    )
    expect(draft['@vocab']).toBe('https://www.w3.org/ns/credentials/issuer-dependent#')
    expect(draft.BitstringStatusList['@context']).toHaveProperty('statusSize')
    expect(published).not.toHaveProperty('@vocab')
    expect(published.BitstringStatusList['@context']).not.toHaveProperty('statusSize')
    expect(getDraftInlineContext(STATUS_V1_CONTEXT_URL)).toBe(getInlineContext(STATUS_V1_CONTEXT_URL))
  })

  it('returns the inline bitstring status context', () => {
    expect(getInlineContext(STATUS_V1_CONTEXT_URL)).toMatchObject({
      '@context': expect.objectContaining({
        BitstringStatusListCredential: expect.any(String),
        BitstringStatusList: expect.any(Object),
        BitstringStatusListEntry: expect.any(Object),
      }),
    })
  })

  it('returns undefined for contexts that are not cached', () => {
    expect(getInlineContext('https://example.com/context/v1')).toBeUndefined()
  })
})
