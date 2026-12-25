import type { Policy } from '../.github/scripts/codeql-release-gate'

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  exitCode,
  formatSummary,
  main,
  parsePolicy,
  runGate,
  securitySeverity,
} from '../.github/scripts/codeql-release-gate'

const POLICY_FILE = join(__dirname, '..', '.github', 'codeql', 'release-gate.json')
const COMMIT = 'a'.repeat(40)
const OTHER_COMMIT = 'b'.repeat(40)
const REF = 'refs/tags/v9.9.9'
const NOW = Date.parse('2026-01-02T00:00:00Z')
const JS = '/language:javascript-typescript'
const ACTIONS = '/language:actions'

type Json = Record<string, any>

const policy = parsePolicy(readFileSync(POLICY_FILE, 'utf8'))

const analysis = (id: number, category: string, changes: Json = {}): Json => ({
  id,
  category,
  ref: REF,
  commit_sha: COMMIT,
  tool: { name: 'CodeQL' },
  created_at: '2026-01-01T23:00:00Z',
  error: '',
  warning: '',
  rules_count: 5,
  results_count: 0,
  ...changes,
})

const RULES = [
  { id: 'js/critical', properties: { 'security-severity': '9.8' } },
  { id: 'js/high', properties: { 'security-severity': '7.0' } },
  { id: 'js/medium', properties: { 'security-severity': '6.9' } },
  { id: 'js/bad-score', properties: { 'security-severity': 'n/a' } },
  { id: 'js/quality', properties: {}, defaultConfiguration: { level: 'warning' } },
]

const finding = (ruleId: string, alert?: number, changes: Json = {}): Json => ({
  ruleId,
  level: 'warning',
  properties: alert === undefined ? {} : { 'github/alertNumber': alert },
  locations: [{ physicalLocation: { artifactLocation: { uri: 'src/secret-place.ts' }, region: { startLine: 7 } } }],
  ...changes,
})

const sarif = (results: Json[], changes: Json = {}): Json => ({
  runs: [
    {
      tool: { driver: { name: 'CodeQL' }, extensions: [{ name: 'codeql/javascript-queries', rules: RULES }] },
      versionControlProvenance: [{ revisionId: COMMIT }],
      results,
      ...changes,
    },
  ],
})

interface Api {
  analyses: unknown
  sarifs: Record<string, unknown>
  alerts: Record<string, unknown>
}

/** A repository whose JavaScript analysis has the given results. */
const api = (results: Json[] = [], alerts: Record<string, unknown> = {}): Api => ({
  analyses: [analysis(1, JS, { results_count: results.length }), analysis(2, ACTIONS)],
  sarifs: { 1: sarif(results), 2: sarif([]) },
  alerts,
})

const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

function serve(data: Api, requests: string[] = []): typeof fetch {
  return (async (input: unknown) => {
    const url = new URL(String(input))
    requests.push(url.pathname + url.search)
    const [, kind, id] = url.pathname.match(/\/code-scanning\/(analyses|alerts)(?:\/(\d+))?$/) ?? []
    if (kind === 'analyses' && !id) {
      const page = Number(url.searchParams.get('page'))
      return respond(Array.isArray(data.analyses) ? data.analyses.slice((page - 1) * 100, page * 100) : data.analyses)
    }
    const body = kind === 'analyses' ? data.sarifs[id] : data.alerts[id]
    return body === undefined ? respond({ message: 'Not Found' }, 404) : respond(body)
  }) as typeof fetch
}

const run = (fetchFn: typeof fetch, changes: Partial<Parameters<typeof runGate>[0]> = {}) =>
  runGate({
    repo: 'owner/name',
    commit: COMMIT,
    ref: REF,
    policy,
    token: 'secret-token',
    fetchFn,
    now: () => NOW,
    sleep: async () => undefined,
    ...changes,
  })

const dismissed = (number: number, reason: string, comment: string | null = 'reviewed'): Json => ({
  number,
  state: 'dismissed',
  dismissed_reason: reason,
  dismissed_comment: comment,
})

describe('CodeQL release gate', () => {
  describe('decision', () => {
    test('passes when every required analysis is clean', async () => {
      const result = await run(serve(api()))
      expect(result).toMatchObject({ outcome: 'pass', findings: [], problems: [] })
      expect(exitCode(result)).toBe(0)
    })

    test.each(['js/critical', 'js/high'])('blocks an open %s finding', async (rule) => {
      const result = await run(serve(api([finding(rule, 11)], { 11: { number: 11, state: 'open' } })))
      expect(result.outcome).toBe('blocked')
      expect(exitCode(result)).toBe(1)
    })

    test('blocks a finding in the second analysis', async () => {
      const data = api([], { 11: { number: 11, state: 'open' } })
      data.analyses = [analysis(1, JS), analysis(2, ACTIONS, { results_count: 1 })]
      data.sarifs[2] = sarif([finding('js/high', 11)])
      expect((await run(serve(data))).outcome).toBe('blocked')
    })

    test('blocks a finding that GitHub calls fixed on another branch', async () => {
      const result = await run(serve(api([finding('js/high', 11)], { 11: { number: 11, state: 'fixed' } })))
      expect(result.outcome).toBe('blocked')
    })

    test('reports findings below the blocking severity without blocking', async () => {
      const result = await run(serve(api([finding('js/medium', 11), finding('js/quality', 12)])))
      expect(result.outcome).toBe('pass')
      expect(result.findings.map(({ severity }) => severity)).toEqual(['medium', 'unscored warning'])
    })

    test('blocks a rule without security severity at error level', async () => {
      const data = api([finding('js/quality', 11, { level: 'error' })], { 11: { number: 11, state: 'open' } })
      expect((await run(serve(data))).outcome).toBe('blocked')
    })

    test('uses the severities of the policy', async () => {
      const strict: Policy = { ...policy, blockingSecuritySeverities: ['critical', 'high', 'medium'] }
      const data = api([finding('js/medium', 11)], { 11: { number: 11, state: 'open' } })
      expect((await run(serve(data), { policy: strict })).outcome).toBe('blocked')
    })

    test.each([
      [10, 'critical'],
      [9, 'critical'],
      [8.9, 'high'],
      [7, 'high'],
      [6.9, 'medium'],
      [4, 'medium'],
      [3.9, 'low'],
    ])('maps score %p to %s', (score, severity) => {
      expect(securitySeverity(score)).toBe(severity)
    })
  })

  describe('exceptions', () => {
    test.each(['false positive', 'used in tests', 'mitigated'])('accepts a dismissal as %s', async (reason) => {
      const result = await run(serve(api([finding('js/critical', 11)], { 11: dismissed(11, reason) })))
      expect(result.outcome).toBe('pass')
      expect(result.findings[0]).toMatchObject({ blocking: false, note: `dismissed as ${reason}` })
    })

    test.each([
      ["won't fix", dismissed(11, "won't fix")],
      ['no comment', dismissed(11, 'false positive', null)],
      ['a blank comment', dismissed(11, 'false positive', '  ')],
      ['no reason', { ...dismissed(11, ''), dismissed_reason: null }],
    ])('does not accept a dismissal with %s', async (_, alert) => {
      expect((await run(serve(api([finding('js/high', 11)], { 11: alert })))).outcome).toBe('blocked')
    })

    test('blocks when one of two findings is dismissed', async () => {
      const alerts = { 11: dismissed(11, 'false positive'), 12: { number: 12, state: 'open' } }
      const result = await run(serve(api([finding('js/high', 11), finding('js/high', 12)], alerts)))
      expect(result.findings.map(({ blocking }) => blocking)).toEqual([false, true])
      expect(result.outcome).toBe('blocked')
    })
  })

  describe('fails closed', () => {
    const expectError = async (fetchFn: typeof fetch, problem: RegExp, changes = {}) => {
      const result = await run(fetchFn, changes)
      expect(result.outcome).toBe('error')
      expect(result.problems.join()).toMatch(problem)
      expect(exitCode(result)).toBe(2)
    }
    const withJs = (changes: Json): Api => ({ ...api(), analyses: [analysis(1, JS, changes), analysis(2, ACTIONS)] })

    test('no analysis at all', () => expectError(serve({ ...api(), analyses: [] }), /No CodeQL analysis/))
    test('one language missing', () =>
      expectError(serve({ ...api(), analyses: [analysis(1, JS)] }), /No CodeQL analysis.*\/language:actions/))
    test('analysis of another commit', () =>
      expectError(serve(withJs({ commit_sha: OTHER_COMMIT })), /only other commits/))
    test('analysis of another ref', () => expectError(serve(withJs({ ref: 'refs/heads/main' })), /No CodeQL analysis/))
    test('analysis of another tool', () => expectError(serve(withJs({ tool: { name: 'Other' } })), /No CodeQL/))
    test('stale analysis', () => expectError(serve(withJs({ created_at: '2025-12-31T23:59:59Z' })), /older than 24/))
    test('analysis from the future', () =>
      expectError(serve(withJs({ created_at: '2026-01-03T00:00:00Z' })), /creation time/))
    test('analysis without a date', () => expectError(serve(withJs({ created_at: undefined })), /creation time/))
    test('analysis error', () => expectError(serve(withJs({ error: 'boom' })), /reported an error/))
    test('analysis warning', () => expectError(serve(withJs({ warning: 'truncated' })), /reported a warning/))
    test('analysis without an error field', () => expectError(serve(withJs({ error: undefined })), /reported an error/))
    test('analysis that ran no rules', () => expectError(serve(withJs({ rules_count: 0 })), /ran no rules/))
    test('fewer results than announced', () => expectError(serve(withJs({ results_count: 1 })), /incomplete/))
    test('results of another commit', () => {
      const data = api()
      data.sarifs[1] = sarif([], { versionControlProvenance: [{ revisionId: OTHER_COMMIT }] })
      return expectError(serve(data), /belong to another commit/)
    })
    test('SARIF without runs', () => {
      const data = api()
      data.sarifs[1] = { runs: [] }
      return expectError(serve(data), /incomplete/)
    })
    test('SARIF without results', () => {
      const data = api()
      data.sarifs[1] = sarif([], { results: undefined })
      return expectError(serve(data), /not a list/)
    })
    test('missing SARIF', () => {
      const data = api()
      delete data.sarifs[1]
      return expectError(serve(data), /analyses\/1 failed: HTTP 404/)
    })
    test('alert that cannot be read', () => expectError(serve(api([finding('js/high', 11)])), /alerts\/11 failed/))
    test('unexpected list', () => expectError(serve({ ...api(), analyses: { message: 'x' } }), /not a list/))

    test('an error in one analysis wins over a clean other one', () => {
      const data = api()
      data.analyses = [analysis(1, JS), analysis(2, ACTIONS, { error: 'boom' })]
      return expectError(serve(data), /actions reported an error/)
    })

    test('the newest analysis counts, even if an older one was clean', () => {
      const failed = analysis(3, JS, { created_at: '2026-01-01T23:30:00Z', error: 'boom' })
      return expectError(serve({ ...api(), analyses: [failed, analysis(1, JS), analysis(2, ACTIONS)] }), /an error/)
    })

    test.each([
      ['an unknown rule', finding('js/not-listed')],
      ['an unreadable score', finding('js/bad-score')],
      ['a finding without alert number', finding('js/high')],
    ])('blocks %s', async (_, result) => {
      expect((await run(serve(api([result])))).outcome).toBe('blocked')
    })

    test('permission errors, without a retry', async () => {
      let calls = 0
      const forbidden = (async () => {
        calls++
        return respond({ message: 'secret-token' }, 403)
      }) as unknown as typeof fetch
      await expectError(forbidden, /failed: HTTP 403$/)
      expect(calls).toBe(1)
    })

    test('server errors and network errors, after retries', async () => {
      let calls = 0
      const failing = (async () => {
        calls++
        if (calls === 1) throw new Error('connection reset, secret-token')
        return respond({}, 502)
      }) as unknown as typeof fetch
      await expectError(failing, /failed: HTTP 502$/)
      expect(calls).toBe(3)
    })

    test('an answer that is not JSON', () =>
      expectError((async () => new Response('<html>')) as unknown as typeof fetch, /no valid response/))

    test.each([
      ['short commit', { commit: 'abc1234' }, /full SHA/],
      ['pull request ref', { ref: 'refs/pull/1/merge' }, /Ref must be/],
      ['repository with a path', { repo: 'a/b/../c' }, /owner\/name/],
      ['no token', { token: '' }, /GITHUB_TOKEN/],
    ])('bad input: %s', (_, changes, problem) => expectError(serve(api()), problem, changes))
  })

  test('recovers from a temporary server error', async () => {
    let failed = false
    const healthy = serve(api())
    const flaky = (async (...args: Parameters<typeof fetch>) => {
      if (failed) return healthy(...args)
      failed = true
      return respond({}, 503)
    }) as typeof fetch
    expect((await run(flaky)).outcome).toBe('pass')
  })

  test('finds the analyses on a later page', async () => {
    const others = Array.from({ length: 100 }, (_, i) => analysis(100 + i, JS, { commit_sha: OTHER_COMMIT }))
    const requests: string[] = []
    const data = { ...api(), analyses: [...others, analysis(1, JS), analysis(2, ACTIONS)] }
    expect((await run(serve(data, requests))).outcome).toBe('pass')
    expect(requests.filter((request) => request.includes('page=2'))).toHaveLength(1)
  })

  describe('summary', () => {
    test('hides rule and location unless details are requested', async () => {
      const result = await run(serve(api([finding('js/high', 11)], { 11: { number: 11, state: 'open' } })))
      const summary = formatSummary(result, policy)
      expect(summary).toContain('FAIL: blocking CodeQL findings')
      expect(summary).toContain('| 11 | high | blocks | not dismissed |')
      expect(summary).not.toMatch(/js\/high|secret-place|secret-token/)
      expect(formatSummary(result, policy, true)).toContain('| js/high | src/secret-place.ts:7 |')
    })
  })

  describe('policy', () => {
    const valid = JSON.parse(readFileSync(POLICY_FILE, 'utf8'))

    test('the committed policy covers the languages that the workflow scans', () => {
      const workflow = readFileSync(join(__dirname, '..', '.github', 'workflows', 'codeql.yml'), 'utf8')
      const languages = workflow.match(/^ +language: \[(.+)\]$/m)?.[1].split(', ') ?? []
      expect(policy.requiredCategories).toEqual(languages.map((language) => `/language:${language}`))
    })

    test.each([
      ['no JSON', '{'],
      ['a list', '[]'],
      ['no required categories', JSON.stringify({ ...valid, requiredCategories: [] })],
      ['no blocking severities', JSON.stringify({ ...valid, blockingSecuritySeverities: [] })],
      ['a misspelt severity', JSON.stringify({ ...valid, blockingSecuritySeverities: ['hihg'] })],
      ['a misspelt key', JSON.stringify({ ...valid, maxAge: 1 })],
      ['a missing key', JSON.stringify({ ...valid, requireDismissalComment: undefined })],
      ['a zero age', JSON.stringify({ ...valid, maxAnalysisAgeHours: 0 })],
    ])('rejects %s', (_, text) => {
      expect(() => parsePolicy(text)).toThrow(/^Policy/)
    })
  })

  describe('command line', () => {
    const errors: string[] = []
    const write = process.stderr.write
    beforeEach(() => {
      errors.length = 0
      process.stderr.write = ((text: string) => errors.push(text) > 0) as typeof process.stderr.write
    })
    afterEach(() => {
      process.stderr.write = write
    })

    test.each([
      ['no commit', [], {}, /--commit is required/],
      ['an unknown option', ['--commit', COMMIT, '--force'], {}, /--force/],
      ['details in GitHub Actions', ['--commit', COMMIT, '--details'], { GITHUB_ACTIONS: 'true' }, /not allowed/],
      ['a missing policy file', ['--commit', COMMIT, '--policy', '/does/not/exist'], {}, /ENOENT/],
    ])('fails with %s', async (_, args, env, message) => {
      expect(await main(args, env as NodeJS.ProcessEnv)).toBe(2)
      expect(errors.join('')).toMatch(message)
    })

    test('fails with a broken policy file', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'release-gate-'))
      try {
        const file = join(directory, 'policy.json')
        writeFileSync(file, '{}')
        expect(await main(['--commit', COMMIT, '--policy', file], {} as NodeJS.ProcessEnv)).toBe(2)
        expect(errors.join('')).toMatch(/^Policy/)
      } finally {
        rmSync(directory, { recursive: true })
      }
    })
  })
})
