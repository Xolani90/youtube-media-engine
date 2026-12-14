# ADR-0032: Gate 2 / FINAL_COMPLIANCE Governance Resolution (Resolves ADR-0031 Section 13)

## 1. Status

**RECORDED, OWNER DECISIONS, GOVERNANCE RESOLUTION. IMPLEMENTATION SEPARATELY AUTHORIZED (a separate Owner implementation authorization is required; none is granted by this record).**

Owner: **Xolani Tshabalala**. Baseline at recording:
`494cfd8c1daa706bfff44a2b593610b4e284843f` (HEAD = origin/main).

This is a **GOVERNANCE RECORD**. It **resolves all five open implementation
decisions listed in ADR-0031 section 13**. It does **not** itself perform
implementation. It **establishes the exact implementation boundary** for the
subsequent, separate Owner implementation authorization.

This record does not change any code, test, configuration, migration or
schema, does not alter authorization behavior, does not modify ADR-0030 or
ADR-0031, and does not add any entry to
`config/authorized_external_actions.json` (which remains `[]`).

## 2. Relationship to ADR-0031

ADR-0031 recorded the Owner decisions G1-G6 and left five items open in its
section 13: (1) the concrete v1 rule set; (2) stale-PASS semantics for an item
already in `FINAL_COMPLIANCE`; (3) the identity and fingerprint fields used for
binding; (4) handling of existing `PRODUCED` items; (5) policy-version-change
semantics.

This record resolves those five items. ADR-0031 is not edited; its text stands
as written, and where its section 13 describes an item as open, this record
supplies the resolution. All ADR-0031 section 9 safety invariants remain
unchanged (section 18).

## 3. Gate 2 v1 rule set

Gate 2 v1 contains **exactly five deterministic rules**:

| Rule ID | Name |
|---|---|
| GC-001 | FINAL_MEDIA_INTEGRITY |
| GC-002 | ASSET_RIGHTS |
| GC-003 | FINAL_METADATA_PRESENCE |
| GC-004 | SCRIPT_MEDIA_CONSISTENCY |
| GC-005 | EXISTING_PROVENANCE |

Overall result:

- **ANY BLOCK -> BLOCK**
- **No BLOCK and one or more REVIEW -> REVIEW**
- **ALL PASS -> PASS**

Missing evidence maps to **REVIEW** unless the specific rule defines the
condition as a BLOCK.

## 4. GC-001 FINAL_MEDIA_INTEGRITY

Evidence: the `media_artifacts` row; `artifact_path`; the persisted
`artifact_checksum`; the actual artifact file.

- **PASS:** the artifact exists, the required evidence exists, and the actual
  SHA-256 of the file matches the persisted `artifact_checksum`.
- **REVIEW:** the artifact row, the file, or required evidence is missing.
- **BLOCK:** checksum mismatch.

## 5. GC-002 ASSET_RIGHTS

The append-only `asset_verifications` history is **authoritative**. The
mutable `assets.verification_status` cache is not the authoritative Gate 2
result.

For every applicable asset, the latest applicable authoritative verification
record is used, determined deterministically by insertion ordering.

- `VERIFIED` -> PASS
- `NOT_VERIFIED` / insufficient evidence -> REVIEW
- `DISPUTED` -> BLOCK
- **Zero applicable assets -> vacuous PASS.**

The compliance record references the actual `asset_verifications` record IDs
relied upon. If applicability cannot be established deterministically, the
result is conservatively **REVIEW**.

## 6. GC-003 FINAL_METADATA_PRESENCE

Evidence: the current `working_title` and `viewer_promise`.

- **PASS** only if both are strings and non-empty after trimming.
- Null, missing, non-string or whitespace-only -> **REVIEW**.
- **No BLOCK condition exists for GC-003.**
- The publication fallback `"Untitled (<id>)"` never satisfies this rule.

No other semantic validation is part of v1 (no length limits, prohibited-term
lists, advertiser suitability, classifiers or scoring).

## 7. GC-004 SCRIPT_MEDIA_CONSISTENCY

Verify the current relationships among `content_versions.script_id`,
`productions.script_id`, `scripts.id`, `scripts.version`, and
`media_artifacts.id` / the associated production-media identity.

- **PASS** only when the current script, production and final-media lineage
  are internally consistent.
- **BLOCK** when they are inconsistent.

No new generalized content identity or hash framework is created.

## 8. GC-005 EXISTING_PROVENANCE

Only existing `decision_log` evidence and existing repository relationships
are used.

- **Script provenance:** the script-generation ACCEPTED row keyed by the
  current content brief, with the current `scripts.content_brief_id`.
- **Brief provenance:** the brief-generation ACCEPTED row keyed by the brief's
  research project, with the current `content_briefs.research_project_id`.
- **Research/source provenance, where the chain exists:**
  `content_briefs.key_claims`, `claim_sources`, `sources`, and existing
  claim-extraction rows keyed by the linked source IDs.

Not used or created: `provider_calls` / `contentId` wiring, a new provenance
subsystem, a new hash or ID, or inference from provider configuration.

Conservative interpretation:

- exactly one applicable accepted-generation row is required where the lineage
  requires it;
- absent required provenance -> **REVIEW**;
- ambiguous provenance -> **REVIEW**;
- multiple extraction rows, where that makes source evidence ambiguous ->
  **REVIEW**;
- lineage is never invented.

GC-005 has no BLOCK condition.

## 9. PASS binding

Every persisted PASS binds:

- **Content:** `content_version_id`; `content_versions.script_id`;
  `scripts.id`; `scripts.version`.
- **Production/media:** `productions.script_id`; `media_artifacts.id`;
  `media_artifacts.artifact_checksum`.
- **Final metadata:** the exact current `working_title` and `viewer_promise`,
  in a deterministic representation.
- **Policy:** the policy pack version; the exact evaluated rule-ID set.
- **Evidence:** relevant `asset_verifications` references; relevant
  `decision_log` references; media artifact / checksum evidence.

No generalized identity or fingerprint framework is introduced.

## 10. Compliance record semantics

Compliance records are **append-only**. "Current" means the **newest
compliance record for the `content_version_id`**. UUIDs and timestamps are
insufficient to establish newest ordering, so the new compliance table's
SQLite insertion ordering / `rowid` is the deterministic ordering mechanism.

A newer REVIEW or BLOCK supersedes an older PASS. An older PASS never
overrides a newer non-PASS.

## 11. Stale PASS

A PASS is **non-authorizing** if any bound value, the policy version, or the
exact rule-ID set no longer matches.

A stale PASS is not a BLOCK, not `NEEDS_REVIEW`, not `FAILED`, and not a new
state. The item's existing state remains unchanged until the final-compliance
stage evaluates it.

For an item in `FINAL_COMPLIANCE`:

- fresh PASS -> append the PASS and remain `FINAL_COMPLIANCE`, without a
  same-state transition;
- REVIEW -> `NEEDS_REVIEW`;
- BLOCK -> `BLOCKED`.

For an item in `PRODUCED`:

- fresh PASS -> `FINAL_COMPLIANCE`;
- REVIEW -> `NEEDS_REVIEW`;
- BLOCK -> `BLOCKED`.

There is no same-state transition and no backward
`FINAL_COMPLIANCE -> PRODUCED` transition. `NEEDS_REVIEW` and `BLOCKED` remain
terminal because their exit workflows are separately deferred.

## 12. Existing PRODUCED items

**No grandfathering.** Every qualifying `PRODUCED` item with a media artifact
must obtain a current Gate 2 PASS before publication. Already-`PUBLISHED`
content is not retroactively evaluated. The final-compliance stage itself
determines whether a PASS is currently valid. Selectors are efficiency filters
only.

## 13. Policy versioning

Gate 2 uses a new explicit, versioned JSON policy pack containing **exactly
the five v1 rule IDs**. The pack is read **fresh** at every Gate 2 evaluation
and at every publication-boundary verification.

A persisted PASS is non-authorizing when the policy version differs or the
exact rule-ID set differs.

There is no automatic global re-evaluation (ADR-0006 D-G12 automation remains
deferred), no policy database and no policy migration framework.

If the policy pack is missing, malformed, unparseable, or does not contain
exactly the five required v1 rule IDs:

- no PASS is established;
- no existing PASS is accepted;
- no state transition occurs;
- REVIEW or BLOCK is not fabricated;
- the deterministic policy-load failure is reported.

## 14. Final lifecycle and runner stage

The canonical stage sequence becomes:

```text
research
-> brief
-> script
-> fact-check
-> originality
-> quality-gate
-> production
-> asset-provisioning
-> rights-verification
-> media-production
-> final-compliance
-> publication
```

The final-compliance stage processes qualifying `PRODUCED` items, and
`FINAL_COMPLIANCE` items whose PASS is no longer valid; evaluates Gate 2;
persists the result; performs the authorized state transition; and **never
publishes**.

## 15. Publication boundary

Gate 2 is enforced **at the publication boundary**, not only in selectors or
the runner. Existing short-circuits for `PUBLISHED`, `AMBIGUOUS`,
`VISIBILITY_MISMATCH`, `PENDING` and quarantine are preserved.

Gate 2 verification occurs **after** the existing media-file check and the
existing rights re-read, and **before** authorization, the durable `PENDING`
claim, and any provider call. It applies to every attempt capable of reaching
the provider, including reclaim of `FAILED` rows.

The publication boundary independently verifies:

1. the current content version;
2. the newest compliance record;
3. decision = PASS;
4. content binding;
5. script binding;
6. production/script consistency;
7. media artifact identity;
8. the actual file checksum;
9. final metadata binding;
10. the current policy version;
11. the current exact rule-ID set;
12. the required evidence references.

Any invalid binding makes the PASS non-authorizing.

Media checksum at publication: (1) resolve the current artifact; (2) confirm
the file exists; (3) compute its SHA-256; (4) compare it to
`media_artifacts.artifact_checksum`; (5) compare that checksum to the checksum
bound in the PASS. Any mismatch makes the PASS non-authorizing.

## 16. Publication-success state coupling

After Gate 2, `FINAL_COMPLIANCE -> PUBLISHED` is the successful publication
transition. A successful provider upload must not depend on a subsequent
incompatible local transition. No `PRODUCED -> PUBLISHED` path may bypass
`FINAL_COMPLIANCE`.

## 17. Implementation boundary and explicit non-scope

The subsequent Owner implementation authorization is limited to: the
`FINAL_COMPLIANCE` state; the state migration; the append-only compliance
table; the versioned Gate 2 policy JSON; the deterministic five-rule
evaluator; compliance persistence; the final-compliance runner stage; the
selection domain in sections 12 and 14; publication-boundary verification;
the publication-success transition; and tests and affected test updates.

This resolution does **not** authorize: scheduler changes; analytics;
learning or autonomous optimization; new providers; SaaS, accounts, tenants,
RBAC or dashboards; workflow builders; generalized risk frameworks;
`RiskPolicy`; `risk_assessments`; synthetic-media detection or disclosure
generation; thumbnail or tag generation; `provider_calls` / `contentId`
wiring; a new retry framework; `FailureClassification` changes; ADR-0030
changes; authorization-config activation; standing PUBLIC authorization; a
`NEEDS_REVIEW` exit workflow; a `BLOCKED` exit workflow; retroactive
`PUBLISHED` compliance; same-state transitions; or a backward
`FINAL_COMPLIANCE -> PRODUCED` transition.

## 18. Preserved safety invariants

All ADR-0031 section 9 safety invariants remain unchanged, including:
Fact-Check, Originality and Quality Gate; Rights Verification and the
publication-time rights re-read; Media Production validation; publication
eligibility; the durable `PENDING` claim before any provider call; unique
`(content_version_id, provider)` publication protection; `AMBIGUOUS`
handling; provider confirmation; retry and quarantine rules; single-run
protection; the SIMULATION veto; and the immediate authorization check.

Gate 2 remains mandatory before unattended PUBLIC YouTube publication. The
ADR-0030 standing authorization remains dormant, and
`config/authorized_external_actions.json` remains `[]`.

## 19. Authorization status

This ADR records the final governance resolution. It does **not** itself
constitute the implementation operation. The Owner may now issue a separate,
explicit implementation authorization bounded exactly by this ADR. No
authorization configuration is activated by recording this ADR.

```text
ADR-0032: RECORDED, OWNER DECISIONS. Governance resolution of ADR-0031 section 13.
All five section 13 items resolved. Gate 2 v1 = GC-001..GC-005.
Implementation NOT performed and NOT authorized by this record;
a separate Owner implementation authorization is required.
ADR-0030 and ADR-0031 unchanged. config/authorized_external_actions.json remains [].
No source, test, config, migration or schema change.
```

## 20. Amendments

Recorded with the implementation that carries them. Each amendment changes
only what it names; every other section of this ADR stands.

### A1. Basis-aware GC-005 (policy pack 1.1.0)

**Finding.** GC-005 assumed every `claim_sources` link comes from claim
extraction and required exactly one `EXTRACTED` row per linked source. A link
created by quote validation (`EVIDENCE_VERIFICATION`) has a different, legitimate
basis that GC-005 could not recognise, and for such a link GC-005 never looked
at the validation evidence at all.

**Decision.**

- `claim_sources` records, at write time and write-once, `basis`
  (`EXTRACTION` | `EVIDENCE_VERIFICATION`), `basis_decision_id` (the
  `decision_log` row that created the link) and `source_content_sha256` (hash of
  `sources.content` when the link was written). The three are set together or
  not at all, and a basis-stamped row cannot be updated, replaced
  (`INSERT OR REPLACE`) or deleted (migration 0034).
- One shared validator (`src/compliance/provenanceBasis.js`) is used by the
  evaluator and, through `collectProvenance`, by the publication-boundary
  verification. For an `EXTRACTION` link: exactly one valid `EXTRACTED` decision
  for the source, and the link names it. For an `EVIDENCE_VERIFICATION` link: a
  `SUPPORTS` / `quote_validated` decision for that exact claim and source, a
  `corroborating` role, and the recorded quote still present in the stored source
  (whitespace-normalised only, the same rule the verifier used). For both: the
  source belongs to the brief's research project (the scope rule legacy links
  are held to) and the stored source content still hashes to the recorded
  value. Each key claim must
  keep at least one valid evidence link, and an invalid link is not excused by a
  valid sibling.
- **Legacy links are not reclassified.** A link with `basis` NULL keeps the
  original strict rule, the original reason strings and the original evidence
  shape. A legacy source that only has verification links therefore still fails
  GC-005; the defect is fixed for links written from this change onward.
- Basis-stamped links add `claim_links` to the evidence references. Evidence for
  legacy-only chains is byte-for-byte unchanged.
- The policy pack version is raised to **1.1.0**. Under section 15 check 10 this
  makes every Gate 2 PASS recorded under 1.0.0 non-authorizing until Gate 2
  re-evaluates it. That is the intended consequence of changing a rule's meaning.

### A2. NEEDS_REVIEW recovery

**Finding.** `NEEDS_REVIEW` was terminal with no recoverable next action
(sections 11 and 17 listed an exit workflow as out of scope).

**Decision.** This amendment supersedes the section 17 exclusion for the
`NEEDS_REVIEW` exit only (the `BLOCKED` exit stays out of scope), on the Owner's
approval of this implementation. The exit is a controlled recovery, never a
status edit:

- A recovery names who initiated it and why, re-runs all five rules against
  current evidence, and appends a new PASS and moves the item to
  `FINAL_COMPLIANCE` only if every rule passes **and** the new PASS passes
  `verifyGate2Pass`; otherwise everything rolls back. If the issue is unresolved
  nothing is appended to `gate2_compliance_records`, the state is unchanged, and
  the attempt is recorded.
- Attempts are kept in the append-only `gate2_review_recoveries` ledger
  (migration 0035). For a content version with an **open Gate 2 `REVIEW`** (a
  Gate 2 `REVIEW` record newer than the PASS of its latest `RECOVERED` ledger
  row), the database refuses any exit from `NEEDS_REVIEW` unless the target is
  `FINAL_COMPLIANCE`, the newest ledger `RECOVERED` row exists, and its PASS is
  still the newest compliance record. The same lock covers the insert path: the
  row cannot be re-created outside `NEEDS_REVIEW` (`INSERT OR REPLACE`, or
  `DELETE` + re-`INSERT`) while the review is open. Appending further compliance
  records or editing the status cannot close an open review.
- Limit: these are database triggers. They stop application code and ordinary
  manual edits; they do not stop a writer who drops the triggers or forges a
  consistent PASS record and ledger row together. Under A2 alone such a forged
  PASS was authorizing at the publication boundary; A3 closes that.
- `NEEDS_REVIEW` has two kinds of origin. A Gate 2 origin (`PRODUCED` or
  `FINAL_COMPLIANCE` -> `NEEDS_REVIEW`) always appends a Gate 2 `REVIEW` record
  and is database-locked as above. Any other origin (for example the Quality
  Gate's aggregate `REVIEW`) has no Gate 2 `REVIEW` record: migration 0035 adds
  no restriction for it, it is not recoverable by `recoverGate2Review`, and its
  exit workflow remains out of scope (section 17).
- Recovery never publishes, calls a provider or consults authorization.
  `FINAL_COMPLIANCE -> PRODUCED`, same-state transitions and the `BLOCKED` exit
  remain unauthorized.

### A3. Publication trust boundary and explicit disposition

**Finding.** Under A1/A2 the publication boundary (`verifyGate2Pass`) checked a
PASS's bindings and evidence references, but trusted the rule results stored
in it. A PASS appended with ordinary SQL, copying the current bindings and
evidence and claiming every rule passed, together with a matching `RECOVERED`
ledger row, moved a failing item to `FINAL_COMPLIANCE` and was authorizing.
Separately, a Gate 2 `NEEDS_REVIEW` could only be recovered, never closed.

**Decision.**

- **Evaluation record** (migration 0036). Every new `gate2_compliance_records`
  row carries `evaluation_json`, canonical JSON (keys sorted) binding: content
  version id, policy id and exact version, the exact sorted rule set, each
  rule's result and reason, the decision, the full binding, the evidence
  references, `evaluated_at` (= the row's `created_at`) and
  `evaluation_sequence` (the row's ordinal within its content version,
  computed in the insert transaction). `evaluation_digest` is SHA-256 of
  `evaluation_json`. The database refuses a new row without both. The policy
  pack must now carry a non-empty `policy_id`.
- **The publication boundary re-establishes the PASS instead of trusting it.**
  After the twelve section 15 checks, `verifyGate2Pass` requires: no
  disposition for the item (13); the record present, canonical and matching
  its digest (14); every row column equal to the record (15); the record valid
  under the ACTIVE policy -- same policy id and version, exactly the policy's
  rule set, each rule present once, none unknown, every result PASS, decision
  PASS (16); the ordinal equal to the row's real position (17); and a fresh
  `evaluateGate2()` now, giving PASS and reproducing the record's rule results,
  binding and evidence exactly (18). The one exclusion in 18 is the
  short-form binding (`evidence.short_form`): a long-form PASS stays
  independent of the short-form artifact, and SHORT_FORM publication checks
  that binding against the actual file in `verifyShortFormBinding`; the stored
  binding is still covered by checks 14-15. Recovery and the Gate 2 stage use
  the same function. Legacy rows without a record are never authorizing.
- **What the digest is not.** It has no key. It detects inconsistent or edited
  records; it does not prove who wrote one, because anyone who can write the
  database can recompute it. There is no cryptographic protection in this
  design. Check 18 is what makes a forged or copied PASS useless: it can only
  pass when the content genuinely passes every rule now, which is exactly when
  a real Gate 2 run would produce the same PASS.
- **Disposition.** `disposeGate2Review` moves a Gate 2-origin `NEEDS_REVIEW` to
  `REJECTED` or `BLOCKED`, naming who and why, in the append-only
  `gate2_review_dispositions` ledger (at most one per content version; it must
  answer the item's newest `REVIEW` while the item is in `NEEDS_REVIEW`) and in
  `decision_log`. The 0035 exit guard is replaced to allow exactly the
  recorded target. A disposed item is terminal (no further state change, no
  re-insert in another state), can never reach `FINAL_COMPLIANCE`, and is never
  authorizing (check 13). This supersedes the section 17 exclusion for the
  Gate 2 `NEEDS_REVIEW` exit to `REJECTED`/`BLOCKED`; exits from `BLOCKED`
  itself remain out of scope.

**Threat model.**

| Actor | Protection |
|---|---|
| Application code, bugs, ordinary manual SQL | Database triggers: append-only records and ledgers, write-once basis links, exit/insert guards, terminal dispositions, evaluation record required. These are guards against misuse, not a security boundary. |
| Writer with unrestricted database access (can drop triggers, write any row) | Cannot make a failing item authorizing by forging compliance records, ledger rows or bindings: check 18 re-derives the result from current evidence. Cannot reopen a disposed item for publication while its disposition row exists. **Can** still forge the underlying evidence itself (asset verifications, decision_log provenance rows, brief metadata, media rows) consistently with a file on disk, or delete a disposition row after dropping its triggers -- the database cannot defend against its own administrator. |
| Write access to code or the policy pack | Out of scope. |
