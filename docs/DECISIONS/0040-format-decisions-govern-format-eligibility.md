# ADR-0040 — Format decisions govern format eligibility, not content compliance

Status: accepted by the owner (target-aware format policy approved 2026-11-18); implemented in
the working tree, not yet committed. Does not amend or supersede ADR-0032; its historical
decision stands unchanged.

## Context

`src/media/formatSelection.js` records one `FORMAT_*` row per content version in `decision_log`
(`FORMAT_LONG_FORM_ONLY`, `FORMAT_SHORT_FORM_ONLY`, `FORMAT_BOTH`, `FORMAT_REVIEW_REQUIRED`,
`FORMAT_UNDECIDED`). Two selectors in `src/autonomous/workSelection.js` consume them:
`selectEligibleShortFormProductions` (new short-form derivatives) and
`selectEligiblePublications` (provider-scoped, new publication attempts).

An uncommitted change had made `FORMAT_UNDECIDED` and `FORMAT_REVIEW_REQUIRED` block **both**
targets for every provider. `FORMAT_UNDECIDED` is recorded when a decisive signal
(`narration_duration`, `short_segment`, evidence depth) cannot be read, so a data gap alone
stopped otherwise Gate-2-passable long-form items from reaching Publication (autonomous-runner
tests 17, 19 and 20 exposed this). ADR-0032 and `docs/` never defined these decisions; the
only prior definition was in code (at HEAD, UNDECIDED meant "legacy behaviour, both formats
stay eligible").

## Decision

`formatsForDecision()` is the single authority; both selectors derive their exclusions from it.

| Decision | Long-form | Short-form |
|---|---|---|
| `FORMAT_LONG_FORM_ONLY` | allowed | blocked |
| `FORMAT_SHORT_FORM_ONLY` | blocked | allowed |
| `FORMAT_BOTH` | allowed | allowed |
| `FORMAT_UNDECIDED` | allowed (all other gates still apply) | no new short-form production |
| `FORMAT_REVIEW_REQUIRED` | blocked | blocked |
| no decision (legacy item) | allowed | allowed |
| unrecognised value passed to `formatsForDecision` | blocked (fail closed) | blocked |

Selectors read only recognised `FORMAT_*` rows. `decisionsExcludingTarget` accepts only the targets `SHORT_FORM` and `LONGFORM` and throws on anything else. The selector compares the **latest** `FORMAT_*` row of a content version. The exclusion applies
only to items with no `publications` row for that provider: existing PENDING, AMBIGUOUS and
retryable FAILED rows stay selectable so reconciliation and retry protection keep working (an
AMBIGUOUS upload may really be live). A `VISIBILITY_MISMATCH` failure remains excluded as before.

## Rationale

1. **Format decisions govern format eligibility, not content compliance.** They answer "which
   delivery formats are worth producing and publishing", using duration, evidence-depth and
   segment heuristics. They say nothing about whether the content may be published at all.
2. **Gate 2 is the compliance gate.** Gate 2 PASS (`runPublication` step 4.7), D-C2
   authorization, rights verification and the claim/idempotency logic decide whether content
   may be published; its REVIEW/BLOCK verdicts hold content regardless of any format decision.
   This ADR changes none of them. An UNDECIDED item still needs every one of them.
3. **Missing signals must not permanently block compliant long-form publication.** UNDECIDED
   records a data gap, not a quality verdict. The long-form artifact is judged by Gate 2 on its
   own evidence (the format decision is recorded earlier in the sweep, so the item still has to
   pass Gate 2 afterwards). Treating the gap as a block would make an incidental measurement
   problem (for example an unreadable `render_spec_json`) a permanent, silent publication
   outage. What an UNDECIDED item must not receive is a *new short-form derivative*, because no
   short-form viability was proven and the system never steers by a guess.
4. **REVIEW_REQUIRED blocks both formats.** It is recorded only when every decisive signal is
   present and neither format meets its minimum (`NO_FORMAT_MEETS_MINIMUMS`). That is a
   positive finding that nothing is worth delivering as it stands, so both targets are held
   until a person resolves it. It is a format-selection review, not a content-wide hold;
   single-format blocking is already expressed by LONG_FORM_ONLY and SHORT_FORM_ONLY.

## Reconsidering UNDECIDED

UNDECIDED is the only non-final decision. `runFormatSelection({ ..., reconsiderUndecided: true })`
re-collects the signals for an UNDECIDED item. If they now yield a different decision, a new
row is appended; the latest row governs both selectors and the UNDECIDED row stays as history.
If a decisive signal is still missing, nothing is written. Every other decision is final and
idempotent, with or without the flag.

This is a **programmatic API only**. No operator command, script, scheduled job or stage calls
it: the autonomous sweep never passes the flag, and no CLI exposes it. Reconsideration therefore
does not happen automatically, and today it can only be triggered by writing code or a one-off
script that calls `runFormatSelection` with the flag. Until an operational command is added (a
separate, explicitly authorized change), an UNDECIDED item keeps long-form eligibility and gets no
short-form derivative. This ADR deliberately adds no automatic reconsideration workflow.
REVIEW_REQUIRED has no automated resolution path; resolving it is an owner decision.

## Consequences

- Long-form items with an UNDECIDED decision can publish, subject to Gate 2, D-C2 and rights.
  They skip the 180 s and evidence-depth heuristics, which are format-quality checks, not
  compliance gates (the HEAD behaviour was the same).
- Short-form providers (`youtube_shorts`, `tiktok`, `facebook_reels`) never receive a new
  attempt for UNDECIDED or REVIEW_REQUIRED items.
- Not verified here: production readiness, live publication, SIMULATION/`AUTONOMOUS_ENABLED`
  behaviour in a deployed run. Both stay as configured.
