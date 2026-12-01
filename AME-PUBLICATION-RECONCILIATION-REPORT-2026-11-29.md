# AME Publication Reconciliation Report — 2026-11-29

## Purpose

B7 required durable, restart-safe publication evidence and a safe operator path for `PENDING` / `AMBIGUOUS` / visibility-mismatch attempts. The solution is a donor-derived ledger plus an explicit-evidence reconciliation service and CLI. It is deliberately provider-neutral and offline.

## Files

| File | Role |
|---|---|
| `src/publication/uploadLedger.js` | SQLite attempt ledger, canonical request signature, session binding, success immutability, quota-stop status, read-only report. |
| `src/publication/reconciliation.js` | Read-only triage report and operator-evidence recording. No provider call, no auto-retry, no lifecycle transition. |
| `scripts/reconcile-publication.js` | Operator CLI: `--list` plus explicit-evidence apply. Exits 0 = listed/applied, 1 = refused/failed, 2 = usage error. |
| `tests/unit/publication-upload-ledger.test.js` | 6 unit tests for identity, signature, immutability, sessions, quota-stop and report. |
| `tests/integration/publication-reconciliation.test.js` | 5 integration tests over real SQLite rows. |
| `tests/integration/publication-reconciliation-cli.test.js` | 5 CLI tests including child-process clean exit. |
| `THIRD_PARTY_NOTICES.md` | MIT attribution and full notice for the donor algorithm. |

## Ledger invariants

- Identity is `(artifact SHA-256, provider)`. A path, size or mtime alone is never enough.
- `requestSignature()` canonicalizes title, description, tags, requested publish time, visibility and upload settings before hashing. A resumable session is returned only when its signature still matches the exact request.
- `recordStarted()` claims an attempt before the external side effect. A previously confirmed `SUCCESS` is immutable: later attempts cannot downgrade status, replace the publication id, clear the item id or increment the count.
- `recordResult()` refuses a `SUCCESS` without a provider-confirmed item id. A `QUOTA_STOP` status is recorded distinctly from an ordinary failure.
- `findConfirmed()` returns a row only for `SUCCESS` with a non-empty provider item id and, when supplied, a matching request signature.
- `report()` is a read-only view of persisted attempts.

## Reconciliation invariants

- `buildReconciliationReport()` selects only `PENDING`, `AMBIGUOUS` or visibility-mismatch publications. It reports artifact identity, ledger status, confirmed item id, resumable session and `autoRetryAllowed: false`.
- `recordOperatorReconciliation()` requires non-blank publication id, operator, reason, evidence source and a parseable evidence timestamp. `SUCCESS` additionally requires a provider item id.
- Only `PENDING`, `AMBIGUOUS` and visibility-mismatch `FAILED` rows are eligible. A ledger `SUCCESS` cannot be downgraded. An ordinary `FAILED` row is left to the normal pipeline.
- `SUCCESS` writes the provider item id/url and sets the publication row to `PUBLISHED`. `EXPLICIT_FAILURE` records `OPERATOR_RECONCILED_EXPLICIT_FAILURE`. `AMBIGUOUS` is left ambiguous with evidence appended; it is never auto-retried.
- Every applied reconciliation logs a `PUBLICATION_RECONCILED` decision. `content_versions.state` is never transitioned by this module.
- The operator string is a governance-context assertion, not authentication; OS/database access control remains the only practical gate. The CLI never handles credentials and never calls a provider.

## Operator commands

Read-only triage (no evidence rows or publication rows are written; schema initialization is idempotent):

```powershell
node scripts/reconcile-publication.js --list --json
node scripts/reconcile-publication.js --list --content-version <cv-id> --provider youtube
```

Apply explicit evidence from a provider console or equivalent independent source:

```powershell
node scripts/reconcile-publication.js --publication-id <pub-id> --operator OWNER `
  --reason "video id verified in provider console" --confirmed-status SUCCESS `
  --evidence-source provider-console --confirmed-at 2026-11-28T03:59:00.000Z `
  --provider-item-id VIDEO-99 --provider-url https://youtu.be/VIDEO-99 --json
```

`--confirmed-status` accepts `SUCCESS`, `EXPLICIT_FAILURE` or `AMBIGUOUS`. Incomplete evidence is a usage error (exit 2) and writes nothing.

## Verification

- `node --test tests/unit/publication-upload-ledger.test.js`: 6/6 pass.
- `node --test tests/integration/publication-reconciliation.test.js`: 5/5 pass.
- `node --test tests/integration/publication-reconciliation-cli.test.js`: 5/5 pass, exit 0, no unhandled rejection or orphaned child handle.
- Publication batch (pipelines, ledger, adapters, E2E, provider-scoped retry, reconciliation and CLI): 135/135 pass, 0 fail, 0 skip; `C:\Users\xolan\AppData\Local\Temp\opencode\ame-verify-publication-20261128.log`.
- The CLI child process test runs in the repository root against a disposable database and asserts clean stderr and normal exit.

## Closure decision

B7 is closed for the permitted simulation/offline boundary. No provider API, OAuth token, credential, network call, automatic retry, lifecycle transition or live publication was used. Ledger hits remain evidence only and do not weaken Gate 2, rights checks or publication authorization.
