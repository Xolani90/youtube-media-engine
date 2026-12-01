# AME End-to-End Simulation Report — 2026-11-29

## Command and result

```powershell
node --import ./tests/helpers/pin-narration-espeak.mjs --test --test-concurrency=1 --test-timeout=600000 `
  tests/integration/discovery-topk2-media-cardinality.test.js `
  tests/integration/autonomous-full-chain-rehearsal.test.js `
  tests/integration/autonomous-entrypoint-full-chain-rehearsal.test.js
```

Result: **20 tests, 20 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo; exit 0; 598,905 ms.** Log: `C:\Users\xolan\AppData\Local\Temp\opencode\ame-e2e-final-20261129.log`.

## What is real

- SQLite migrations and real `SqliteStorageDriver` in disposable databases.
- Canonical `runAutonomousEntrypoint()` / `runAutonomousOperation()` runner, guard Acquisition/refusal/release, stage ordering, retry/quarantine behavior and decision logging.
- Discovery top-K selection and lineage cardinality; Research, Brief, Script, Production, Asset Provisioning, Rights Verification, Media, Gate 2 and Publication stage code paths.
- Real FFmpeg/ffprobe/espeak-ng execution for media artifacts under the pinned narration helper.
- Real exactly-one retention selector refusal/acceptance behavior.
- Rights stage runs for real; test fixtures are explicitly labelled when a fixture verdict is used.

## Provider boundaries (stubbed, not live)

- LLM router returns provider-free deterministic JSON fixtures.
- Research source provider and fetch implementation are deterministic fixtures; every test that installs the network guard asserts `networkAttempts` is empty.
- Asset provider is a labelled synthetic PNG provider (or explicitly labelled fixture); real rights policy still runs against it and fails closed.
- Publication adapter is a recording mock. No provider call, credential, token, OAuth flow, HTTP request or paid service is used.
- The test harness temporarily sets config flags for isolation and restores them in `finally`; it does not change `.env` or production defaults.

## Coverage highlights

- topK=2 with two viable candidates produces two distinct full lineages and two checksummed media artifacts; the retention selector correctly refuses ambiguous two-row state.
- topK=2 with one failing research candidate produces one media row; partial success is visible rather than silently counted as two.
- topK=1 produces exactly one handed-off opportunity and one media row.
- Unique-index detector self-test, cardinality constraints, duplicate Brief idempotency, lifecycle-regeneration refusal, retry-after-failure and provenance truthfulness all pass.
- Both full-chain rehearsals reach publication dispatch with `LONG_FORM_ONLY` fixtures and confirm no publication occurs in SIMULATION.

## Closure decision

B6 is closed **for the permitted simulation/offline scope**. The opt-in `scripts/prove-fresh-autonomous-to-media.js` real-network proof was not run because it requires real RSS/LLM/Pixabay keys and cost-bearing calls, which are excluded by the task constraints. No claim of live-network or real-provider proof is made.
