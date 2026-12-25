/**
 * Release gate: decides from the CodeQL results of one exact commit whether that commit may be released.
 *
 * It fails closed. Only a complete, recent analysis of the commit without blocking findings passes; everything else,
 * including API errors and answers it does not understand, fails. Policy: .github/codeql/release-gate.json.
 * Documentation: docs/release-security-gate.md.
 *
 * The default output is safe for the public logs of a public repository: it names alert numbers and severities, not
 * the rule or the location of an unfixed finding. `--details` prints those and is refused in GitHub Actions.
 *
 * Exit codes: 0 pass, 1 blocked by findings, 2 no trustworthy result (missing, stale, incomplete, API error, usage).
 */
import { appendFileSync, readFileSync } from 'fs'
import { join } from 'path'
import { parseArgs } from 'util'

const SECURITY_SEVERITIES = ['critical', 'high', 'medium', 'low']
const LEVELS = ['error', 'warning', 'note', 'none']
const DISMISSAL_REASONS = ['false positive', "won't fix", 'used in tests', 'mitigated']
const PAGE_SIZE = 100
const MAX_PAGES = 10
const MAX_ATTEMPTS = 3
const REQUEST_TIMEOUT_MS = 30_000
const CLOCK_SKEW_MS = 5 * 60_000

export interface Policy {
  requiredCategories: string[]
  blockingSecuritySeverities: string[]
  blockingUnscoredLevels: string[]
  acceptedDismissalReasons: string[]
  requireDismissalComment: boolean
  maxAnalysisAgeHours: number
}

export interface Finding {
  category: string
  alert?: number
  /** critical, high, medium or low; `unscored <level>` for rules without a security severity; or `unknown` */
  severity: string
  blocking: boolean
  /** Why a finding of a blocking severity does or does not block */
  note: string
  rule: string
  location: string
}

export interface GateResult {
  outcome: 'pass' | 'blocked' | 'error'
  commit: string
  ref: string
  findings: Finding[]
  problems: string[]
}

export interface GateInput {
  repo: string
  commit: string
  ref: string
  policy: Policy
  token: string
  apiUrl?: string
  fetchFn?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** A reason why no trustworthy result exists. The message must be safe to print in a public log. */
export class GateError extends Error {}

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

function asObject(value: unknown, what: string): Json {
  if (!isObject(value)) throw new GateError(`Unexpected API response: ${what} is not an object`)
  return value
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new GateError(`Unexpected API response: ${what} is not a list`)
  return value
}

const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : [])

export function parsePolicy(text: string): Policy {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new GateError('Policy is not valid JSON')
  }
  if (!isObject(raw)) throw new GateError('Policy must be a JSON object')
  const policy = raw

  const list = (key: string, allowed?: string[], mayBeEmpty = false): string[] => {
    const value = policy[key]
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item !== '')) {
      throw new GateError(`Policy: ${key} must be a list of strings`)
    }
    if (!mayBeEmpty && value.length === 0) throw new GateError(`Policy: ${key} must not be empty`)
    const unknown = value.filter((item) => allowed && !allowed.includes(item))
    if (unknown.length > 0) throw new GateError(`Policy: ${key} has unknown values: ${unknown.join(', ')}`)
    return value
  }

  const { requireDismissalComment, maxAnalysisAgeHours } = policy
  if (typeof requireDismissalComment !== 'boolean') {
    throw new GateError('Policy: requireDismissalComment must be true or false')
  }
  if (typeof maxAnalysisAgeHours !== 'number' || !Number.isFinite(maxAnalysisAgeHours) || maxAnalysisAgeHours <= 0) {
    throw new GateError('Policy: maxAnalysisAgeHours must be a positive number')
  }
  const result: Policy = {
    requiredCategories: list('requiredCategories'),
    blockingSecuritySeverities: list('blockingSecuritySeverities', SECURITY_SEVERITIES),
    blockingUnscoredLevels: list('blockingUnscoredLevels', LEVELS, true),
    acceptedDismissalReasons: list('acceptedDismissalReasons', DISMISSAL_REASONS, true),
    requireDismissalComment,
    maxAnalysisAgeHours,
  }
  const unknownKeys = Object.keys(policy).filter((key) => !(key in result))
  if (unknownKeys.length > 0) throw new GateError(`Policy: unknown settings: ${unknownKeys.join(', ')}`)
  return result
}

type Get = (path: string, accept?: string) => Promise<unknown>

function createClient(input: GateInput): Get {
  const fetchFn = input.fetchFn ?? fetch
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const base = `${input.apiUrl ?? 'https://api.github.com'}/repos/${input.repo}/code-scanning`

  return async (path, accept = 'application/vnd.github+json') => {
    // Errors name the endpoint only, never the response body or the request headers
    const endpoint = path.split('?')[0]
    for (let attempt = 1; ; attempt++) {
      let failure: string
      let retry = true
      try {
        const response = await fetchFn(`${base}${path}`, {
          headers: {
            Accept: accept,
            Authorization: `Bearer ${input.token}`,
            'User-Agent': 'codeql-release-gate',
            'X-GitHub-Api-Version': '2022-11-28',
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
        if (response.ok) return await response.json()
        failure = `HTTP ${response.status}`
        retry = response.status === 429 || response.status >= 500
      } catch {
        failure = 'no valid response'
      }
      if (!retry || attempt === MAX_ATTEMPTS) throw new GateError(`GitHub API request ${endpoint} failed: ${failure}`)
      await sleep(attempt * 2000)
    }
  }
}

const createdAt = (analysis: Json): number => Date.parse(String(analysis.created_at))

/** Returns the newest CodeQL analysis of the exact commit and ref for every required category. */
async function findAnalyses(get: Get, input: GateInput): Promise<Map<string, Json>> {
  const { commit, ref, policy } = input
  const found = new Map<string, Json>()
  let otherCommits = false

  for (let page = 1; page <= MAX_PAGES; page++) {
    const query = `tool_name=CodeQL&sort=created&direction=desc&per_page=${PAGE_SIZE}&page=${page}`
    const items = asArray(await get(`/analyses?${query}`), 'analyses').map((item) => asObject(item, 'analysis'))
    for (const analysis of items) {
      if (analysis.ref !== ref || !isObject(analysis.tool) || analysis.tool.name !== 'CodeQL') continue
      if (analysis.commit_sha !== commit) {
        otherCommits = true
        continue
      }
      const category = String(analysis.category)
      const previous = found.get(category)
      if (!previous || createdAt(analysis) > createdAt(previous)) found.set(category, analysis)
    }
    if (items.length < PAGE_SIZE || policy.requiredCategories.every((category) => found.has(category))) break
  }

  const missing = policy.requiredCategories.filter((category) => !found.has(category))
  if (missing.length > 0) {
    const hint = otherCommits ? ' (only other commits of this ref were analysed)' : ''
    throw new GateError(`No CodeQL analysis of this commit for ${missing.join(', ')}${hint}`)
  }
  return new Map(policy.requiredCategories.map((category) => [category, found.get(category) as Json]))
}

function checkAnalysis(category: string, analysis: Json, policy: Policy, now: number): void {
  // An absent field is as untrustworthy as a reported error
  if (analysis.error !== '') throw new GateError(`CodeQL analysis ${category} reported an error`)
  if (analysis.warning !== '')
    throw new GateError(`CodeQL analysis ${category} reported a warning, it may be incomplete`)
  if (typeof analysis.rules_count !== 'number' || analysis.rules_count < 1) {
    throw new GateError(`CodeQL analysis ${category} ran no rules`)
  }
  const age = now - createdAt(analysis)
  if (!(age >= -CLOCK_SKEW_MS)) throw new GateError(`CodeQL analysis ${category} has no valid creation time`)
  if (age > policy.maxAnalysisAgeHours * 3_600_000) {
    throw new GateError(`CodeQL analysis ${category} is older than ${policy.maxAnalysisAgeHours} hours`)
  }
}

function findRule(run: Json, result: Json): Json | undefined {
  const tool = isObject(run.tool) ? run.tool : {}
  const reference = isObject(result.rule) ? result.rule : {}
  const id = result.ruleId ?? reference.id
  if (typeof id !== 'string') return undefined
  return [tool.driver, ...objects(tool.extensions)]
    .flatMap((component) => (isObject(component) ? objects(component.rules) : []))
    .find((rule) => rule.id === id)
}

/** Same thresholds as GitHub: https://docs.github.com/code-security/code-scanning/managing-code-scanning-alerts */
export function securitySeverity(score: number): string {
  if (score >= 9) return 'critical'
  if (score >= 7) return 'high'
  if (score >= 4) return 'medium'
  return 'low'
}

function classify(rule: Json | undefined, result: Json, policy: Policy): { severity: string; relevant: boolean } {
  if (!rule) return { severity: 'unknown', relevant: true }
  const raw = isObject(rule.properties) ? rule.properties['security-severity'] : undefined
  if (raw !== undefined) {
    const score = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
    if (typeof score !== 'number' || !(score > 0 && score <= 10)) return { severity: 'unknown', relevant: true }
    const severity = securitySeverity(score)
    return { severity, relevant: policy.blockingSecuritySeverities.includes(severity) }
  }
  const defaults = isObject(rule.defaultConfiguration) ? rule.defaultConfiguration : {}
  const level = result.level ?? defaults.level
  if (typeof level !== 'string' || !LEVELS.includes(level)) return { severity: 'unknown', relevant: true }
  return { severity: `unscored ${level}`, relevant: policy.blockingUnscoredLevels.includes(level) }
}

function describeLocation(result: Json): string {
  const physical = objects(result.locations)[0]?.physicalLocation
  if (!isObject(physical) || !isObject(physical.artifactLocation)) return 'unknown location'
  const line = isObject(physical.region) ? physical.region.startLine : undefined
  return `${String(physical.artifactLocation.uri)}:${String(line ?? '?')}`
}

/** Decides whether the dismissal of an alert is an accepted exception. */
async function checkDismissal(get: Get, alert: number, policy: Policy): Promise<{ accepted: boolean; note: string }> {
  const details = asObject(await get(`/alerts/${alert}`), 'alert')
  if (details.number !== alert) throw new GateError('Unexpected API response: wrong alert')
  if (details.state !== 'dismissed') return { accepted: false, note: 'not dismissed' }
  const reason = String(details.dismissed_reason)
  if (!policy.acceptedDismissalReasons.includes(reason)) {
    return { accepted: false, note: 'dismissed, but the reason is not accepted by the policy' }
  }
  const comment = details.dismissed_comment
  if (policy.requireDismissalComment && (typeof comment !== 'string' || comment.trim() === '')) {
    return { accepted: false, note: 'dismissed without a comment' }
  }
  return { accepted: true, note: `dismissed as ${reason}` }
}

async function readFindings(get: Get, category: string, analysis: Json, input: GateInput): Promise<Finding[]> {
  if (typeof analysis.id !== 'number') throw new GateError('Unexpected API response: analysis without id')
  const sarif = asObject(await get(`/analyses/${analysis.id}`, 'application/sarif+json'), 'SARIF')
  const runs = asArray(sarif.runs, 'SARIF runs').map((run) => asObject(run, 'SARIF run'))
  const provenance = runs.flatMap((run) => objects(run.versionControlProvenance))
  if (provenance.some(({ revisionId }) => revisionId !== undefined && revisionId !== input.commit)) {
    throw new GateError(`CodeQL results ${category} belong to another commit`)
  }
  const results = runs.flatMap((run) =>
    asArray(run.results, 'SARIF results').map((result) => ({ run, result: asObject(result, 'SARIF result') })),
  )
  if (runs.length === 0 || results.length !== analysis.results_count) {
    throw new GateError(`CodeQL results ${category} are incomplete`)
  }

  const findings: Finding[] = []
  for (const { run, result } of results) {
    const { severity, relevant } = classify(findRule(run, result), result, input.policy)
    const number = isObject(result.properties) ? result.properties['github/alertNumber'] : undefined
    const alert = typeof number === 'number' && Number.isInteger(number) ? number : undefined
    let blocking = relevant
    let note = relevant ? 'no alert number, so no exception can apply' : 'below the blocking severity'
    if (relevant && alert !== undefined) {
      const dismissal = await checkDismissal(get, alert, input.policy)
      blocking = !dismissal.accepted
      note = dismissal.note
    }
    const rule = String(result.ruleId ?? 'unknown rule')
    findings.push({ category, alert, severity, blocking, note, rule, location: describeLocation(result) })
  }
  return findings
}

export async function runGate(input: GateInput): Promise<GateResult> {
  const result: GateResult = { outcome: 'error', commit: input.commit, ref: input.ref, findings: [], problems: [] }
  try {
    if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(input.commit)) throw new GateError('Commit must be a full SHA')
    if (!/^refs\/(heads|tags)\/[\w./+-]+$/.test(input.ref))
      throw new GateError('Ref must be refs/heads/* or refs/tags/*')
    if (!/^[\w.-]+\/[\w.-]+$/.test(input.repo)) throw new GateError('Repository must be owner/name')
    if (!input.token) throw new GateError('GITHUB_TOKEN is not set')

    const get = createClient(input)
    const now = (input.now ?? Date.now)()
    for (const [category, analysis] of await findAnalyses(get, input)) {
      checkAnalysis(category, analysis, input.policy, now)
      result.findings.push(...(await readFindings(get, category, analysis, input)))
    }
    result.outcome = result.findings.some((finding) => finding.blocking) ? 'blocked' : 'pass'
  } catch (error) {
    result.outcome = 'error'
    result.problems.push(error instanceof GateError ? error.message : 'Unexpected error while evaluating the results')
  }
  return result
}

const EXIT_CODES = { pass: 0, blocked: 1, error: 2 }
export const exitCode = (result: GateResult): number => EXIT_CODES[result.outcome]

export function formatSummary(result: GateResult, policy: Policy, details = false): string {
  const title = {
    pass: 'PASS: this commit may be released',
    blocked: 'FAIL: blocking CodeQL findings',
    error: 'FAIL: no trustworthy CodeQL result',
  }[result.outcome]
  const lines = [`## CodeQL release gate: ${title}`, '', `- Commit: ${result.commit}`, `- Ref: ${result.ref}`]
  lines.push(`- Blocking severities: ${policy.blockingSecuritySeverities.join(', ')}`)
  for (const problem of result.problems) lines.push(`- Problem: ${problem}`)

  if (result.outcome !== 'error') {
    const blocking = result.findings.filter((finding) => finding.blocking).length
    lines.push(`- Findings: ${result.findings.length}, of which ${blocking} blocking`)
  }
  if (result.findings.length > 0) {
    lines.push('', `| Alert | Severity | Decision | Reason |${details ? ' Rule | Location |' : ''}`)
    lines.push(`| --- | --- | --- | --- |${details ? ' --- | --- |' : ''}`)
    for (const { alert, severity, blocking, note, rule, location } of result.findings) {
      const row = `| ${alert ?? 'none'} | ${severity} | ${blocking ? 'blocks' : 'allowed'} | ${note} |`
      lines.push(details ? `${row} ${rule} | ${location} |` : row)
    }
  }
  if (result.outcome !== 'pass') lines.push('', 'What to do: docs/release-security-gate.md')
  return `${lines.join('\n')}\n`
}

const USAGE = `Usage: bun .github/scripts/codeql-release-gate.ts --commit <full sha> [options]
  --ref <ref>      ref that was analysed (default refs/heads/main)
  --repo <o/r>     repository (default $GITHUB_REPOSITORY, else credebl/agent-controller)
  --policy <file>  policy file (default .github/codeql/release-gate.json)
  --details        also print rule and location, never in GitHub Actions
The token is read from GITHUB_TOKEN.
`

export async function main(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  try {
    const { values } = parseArgs({
      args,
      options: {
        commit: { type: 'string' },
        ref: { type: 'string', default: 'refs/heads/main' },
        repo: { type: 'string', default: env.GITHUB_REPOSITORY || 'credebl/agent-controller' },
        policy: { type: 'string', default: join(__dirname, '..', 'codeql', 'release-gate.json') },
        details: { type: 'boolean', default: false },
      },
    })
    if (!values.commit) throw new GateError('--commit is required')
    if (values.details && env.GITHUB_ACTIONS) throw new GateError('--details is not allowed in GitHub Actions')

    const policy = parsePolicy(readFileSync(String(values.policy), 'utf8'))
    const result = await runGate({
      repo: String(values.repo),
      commit: values.commit,
      ref: String(values.ref),
      policy,
      token: env.GITHUB_TOKEN ?? '',
      apiUrl: env.GITHUB_API_URL || undefined,
    })
    const summary = formatSummary(result, policy, values.details)
    process.stdout.write(summary)
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary)
    return exitCode(result)
  } catch (error) {
    process.stderr.write(`${isObject(error) ? String(error.message) : 'Unexpected error'}\n\n${USAGE}`)
    return EXIT_CODES.error
  }
}

if (require.main === module) {
  void main(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    () => process.exit(EXIT_CODES.error),
  )
}
