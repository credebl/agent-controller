# Release security gate

A release image is built only if CodeQL has scanned the tagged commit and found nothing that blocks. The gate fails closed: without a trustworthy result there is no release.

## How it works

1. [`codeql.yml`](../.github/workflows/codeql.yml) scans the JavaScript/TypeScript code and the GitHub Actions workflows on pull requests to `main`, on every push to `main` and weekly. It uses the default CodeQL query suite.
2. A `v*` tag starts [Continuous Delivery](../.github/workflows/continuous-delivery.yml), which runs the same scan on the tagged commit.
3. [`codeql-release-gate.ts`](../.github/scripts/codeql-release-gate.ts) reads the results of that commit and tag from the code scanning API and decides. The image jobs need this job, so nothing is built or pushed unless it passes.

The gate does not stop anyone from pushing a tag or writing a GitHub release by hand. It also works only for commits that contain it: a tag on an older commit runs the workflow of that older commit.

## Policy

The policy is in [`.github/codeql/release-gate.json`](../.github/codeql/release-gate.json). Changes go through a pull request.

| Setting                      | Default                                        | Meaning                                                                                                   |
| ---------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `requiredCategories`         | JavaScript/TypeScript and Actions              | Analyses that must exist. Keep in line with the languages in `codeql.yml`                                 |
| `blockingSecuritySeverities` | `critical`, `high`                             | Security severities that block (`critical` from 9.0, `high` from 7.0, `medium` from 4.0, `low` below 4.0) |
| `blockingUnscoredLevels`     | `error`                                        | Levels that block for rules without a security severity                                                   |
| `acceptedDismissalReasons`   | `false positive`, `used in tests`, `mitigated` | Dismissal reasons that count as an exception. `won't fix` does not                                        |
| `requireDismissalComment`    | `true`                                         | A dismissal without a comment does not count                                                              |
| `maxAnalysisAgeHours`        | `24`                                           | Older analyses are stale                                                                                  |

- Alerts that existed before the release block like new ones. There is no baseline.
- Findings below the blocking severities are listed but do not block.
- Only CodeQL results count. Alerts of other tools are ignored.

The gate also fails if:

- an analysis is missing, stale, or belongs to another commit or ref
- an analysis reports an error or a warning, ran no rules, or has fewer results than announced
- a finding has an unknown rule or severity
- the API returns an error or an unexpected answer (temporary errors are retried twice)

## When the gate fails

The job summary shows alert numbers and severities, not rules or locations, because logs of a public repository are public. Maintainers find the details under **Security > Code scanning**, filtered by the tag. Do not copy them into public issues or pull requests.

| Exit code | Meaning               | What to do                                                                            |
| --------- | --------------------- | ------------------------------------------------------------------------------------- |
| `1`       | Blocking findings     | Fix them and release a new version, or record an exception and re-run the failed job  |
| `2`       | No trustworthy result | Read the problem in the summary. Use **Re-run all jobs**, which also repeats the scan |

### Exceptions

Dismiss the alert in GitHub with one of the accepted reasons and a comment that explains why it is safe, then re-run the failed job. GitHub records who dismissed it and when. Reopening the alert ends the exception. The gate does not check who dismissed an alert.

To accept a risk that is neither a false positive nor mitigated, change the policy in a reviewed pull request. There is no switch to skip the gate.

## Run it locally

Check a commit on `main` before you tag it. The token needs read access to code scanning alerts; the command only reads.

```bash
GITHUB_TOKEN=$(gh auth token) bun .github/scripts/codeql-release-gate.ts --commit "$(git rev-parse origin/main)"
```

`--ref refs/tags/v2.4.0` checks a tag instead of `main`. `--details` adds rules and locations; keep that output private. If the analysis is older than 24 hours, re-run the CodeQL workflow of that commit first.

## Repository setting

CodeQL **default setup** must be off, otherwise GitHub rejects the results of `codeql.yml` and every release is blocked. When this workflow is introduced, switch default setup off just before merging, re-run the CodeQL jobs of the pull request, and merge once they pass. Do not switch it back on, because that disables `codeql.yml`.
