# AME Donor Register — 2026-11-29

Two substantive licensed donor contributions are present. Both are attributed in `THIRD_PARTY_NOTICES.md`, and that file is enforced by `tests/unit/third-party-notices.test.js`.

## 1. JEMA-derived media QA diagnostics (existing contribution)

- Upstream: `JEMA-Software-Ltd/faceless-video-pipeline`, MIT, Copyright (c) 2026 JEMA Software Ltd.
- Source inspected: `qc.py` diagnostic concepts `check_single_colour` and `check_filesize`.
- Port: Node.js reimplementation in `src/media/qaWorker.js`, using the project's existing FFmpeg infrastructure. Not copied verbatim.
- Role: diagnostic evidence only; never changes a media outcome and is not enforced as a gate.
- Tests: `tests/unit/media-qa-worker.test.js`, `tests/integration/media-qa-pipeline.test.js`, plus the QC batch recorded in `AME-VERIFICATION-REPORT-2026-11-29.md` (91/91 pass).
- Notice: `THIRD_PARTY_NOTICES.md` heading `## JEMA-derived media QA diagnostics (ported, not copied)`.

## 2. YouTube Bulk Uploader upload-ledger/reconciliation concepts (new contribution)

- Upstream: `gsanders300/Youtube-Bulk-Uploader`, MIT, Copyright (c) 2026 Geoff Sanders.
- Pinned commit: `ef4757d95ed95de5d94ec763da0d4030f776206e` (2026-11-21), tree `9991a5f37e1912d81fc2becfa09414c9880cbf77`, GitHub-verified commit.
- Source URLs:
  - `src/youtube_bulk_uploader/state.py`
  - `src/youtube_bulk_uploader/uploader.py`
  - `tests/test_reliability.py`
- Ported algorithms:
  - durable SQLite attempt ledger with idempotent table creation and WAL/busy-timeout discipline;
  - success immutability (later failures cannot downgrade a confirmed success);
  - canonical request signature bound to resumable sessions (404/410 session-expiry discipline);
  - exact-version identity, here strengthened from path/size/mtime to artifact SHA-256 plus provider;
  - file-change/positive-confirmation discipline: a dangling "success" without a provider item id is refused.
- AME adaptations:
  - uses the existing `SqliteStorageDriver` and AME's artifact checksums;
  - no OAuth, HTTP, Google API, CLI, privacy default, retry loop or scheduler was ported;
  - ledger hits are evidence only: they never authorize a side effect, bypass Gate 2/rights checks, transition `content_versions.state`, or retry an `AMBIGUOUS` publication;
  - operator access is isolated in `scripts/reconcile-publication.js` (read-only list plus explicit-evidence apply).
- Files:
  - `src/publication/uploadLedger.js`
  - `src/publication/reconciliation.js`
  - `scripts/reconcile-publication.js`
  - `tests/unit/publication-upload-ledger.test.js`
  - `tests/integration/publication-reconciliation.test.js`
  - `tests/integration/publication-reconciliation-cli.test.js`
- Tests: 6 unit ledger tests, 5 reconciliation integration tests, 5 CLI tests, all passing; included in the 135/135 publication batch.
- Notice: `THIRD_PARTY_NOTICES.md` heading `## YouTube Bulk Uploader upload-ledger concepts (ported, not copied verbatim)`, including the full MIT text.

## Rejected candidates (recorded, not integrated)

| Candidate | Reason for rejection |
|---|---|
| `JEMA-Software-Ltd/faceless-video-pipeline` as the *second* donor | Already used for diagnostics; reusing it would not add durable reconciliation capability. Its upload ideas have no SQLite ledger, restart-safe duplicate suppression or upload-durability tests. |
| `jigyanshsahu/NimbleVault-YouTube-Automation` | No clean LICENSE file (MIT badge only), no ledger/reconciliation tests, service/framework-coupled schema, no success immutability or session-signature equivalent. |
| `shivsarthak/holdfast` | AGPL-3.0 is a poor fit for a permissive isolated port; general file storage rather than publication reconciliation; no advantage over the MIT, test-backed donor chosen. |
| `JEMA` upload.py as a replacement for the ledger | Useful safety ideas (private/publishAt, caps, bounded retries) but no durability evidence model; would overlap the existing diagnostic contribution. |

No donor code was copied verbatim into AME except the already-vendored third-party components listed in `THIRD_PARTY_NOTICES.md` (vidlint, smartcrop). No new npm dependency was added for either port.

## Addendum 2026-12-09 — SSRF domain (F-1/F-2/F-3 cycle)

Mandatory GitHub/npm donor discovery for IP parsing/classification and SSRF transport defence:

| Candidate | Licence / maintenance evidence | Verdict |
|---|---|---|
| `whitequark/ipaddr.js` 2.5.0 (https://github.com/whitequark/ipaddr.js) | MIT (LICENSE read; Copyright (C) 2011-2017 whitequark); zero runtime deps; npm `latest` 2.5.0, tarball SHA-1 `7d4b6c39f9392fb61cf807de6e425e22c10e061f` verified against the downloaded artifact | **ADOPTED as differential oracle only.** Its IPv4/IPv6 `SpecialRanges` tables were run against AME's classifier over a 95-address boundary corpus. Agreement everywhere except recorded intentional AME-policy divergences (embedded-IPv4 judgement for mapped/translated/NAT64; refusal outside `2000::/3` incl. donor-`unicast` `::2`/`4000::1`; wholesale `2001::/23` refusal incl. donor `amt`/`as112v6:2001:4:112::/48`; IANA-global AS112/AMT IPv4 and `2620:4f:8000::/48` left public). Boundary vectors pinned in `tests/unit/ssrf-pinned-transport-local.test.js`; attributed in `THIRD_PARTY_NOTICES.md` ("ipaddr.js special-range cross-check"). **Rejected as a runtime dependency:** AME policy is stricter than donor named-range defaults and the donor parser would duplicate Node `net` validation without changing any verdict; no donor code shipped. |
| `sindresorhus/is-ip` 5.0.1 (https://github.com/sindresorhus/is-ip) | MIT; npm metadata read 2026-12-09 (latest 5.0.1, last published 2023-08-05) | **REJECTED:** parse/validation only — no special-range classification, no mapped/translated/NAT64 embedded judgement, no zone/rebinding surface. Adds nothing over Node `net.isIP`/`isIPv6` already used. |
| SSRF-specific npm wrappers searched by name (`ssrf-protect`) | npm registry returns 404 for that name (2026-12-09) | **REJECTED / not adoptable:** no such maintained package found under that name; the pinned-transport design here is Node-core (`http`/`https` + custom `lookup`) with no dependency. Inventing a candidate would be fabrication, so none is recorded beyond this note. |

Compatibility notes: AME's `canonicalIpString` output for IPv4-mapped forms
(`::ffff:808:808`) differs textually from ipaddr.js `process()` (which converts
mapped→IPv4, `8.8.8.8`); classifications agree. Donor IPv6 `range()` returns
`unicast` for `::2` and `4000::1`; AME blocks both (outside `2000::/3`) —
intentional fail-closed policy, now pinned by test.

## Addendum 2026-12-09 (independent-verification mandate) — 18-domain programme

Full domain-by-domain register with per-candidate evidence:
`%TEMP%\ame-verify2\DONOR_REGISTER_18.md` (evidence outside repo per mandate).
Summary: domains 1–2 ipaddr.js oracle (above; this cycle's 13,738-spelling fuzz
also found and fixed the zoned-literal classifier gap); domain 3 rss-parser 3.13.0
(MIT) deeply inspected + differentially run — **rejected as dependency**
(`parseURL` raw http/https, unbounded body, no pinning — would regress F-2/F-3;
stale 2023 release), used as oracle only, no code shipped; domain 4 ssri/c2pa
rejected (no seam / no suitable package); domain 5 canonicalize rejected
(Node>=22 vs CI Node 20; persisted-digest compatibility); domain 6 natural
rejected (pg/redis/mongoose deps); domain 7 string-similarity rejected (stale
2021, semantics); domain 8 OPA rejected (sidecar complexity); domain 9 pexels SDK
rejected (stale 2022); domain 10 spdx-expression-parse rejected (no runtime seam);
domain 11 fluent-ffmpeg rejected (**GitHub repo archived**); domain 12 kokoro-js
already adopted; domain 13 vidlint/smartcrop already vendored; domain 14
googleapis rejected/deferred (would wire live publish — owner authorization
required); domain 15 already adopted (2026-11-29); domain 16 pino rejected
(11-dep parallel logging stack); domain 17 cockatiel rejected (Node>=22 CI break;
in-memory vs persisted retry layer); domain 18 tap/ava rejected (ava Node>=22.20
only; tap 20 deps) — built-in runner retained. No new dependency or vendored code
this cycle; no AGPL/GPL/copyleft adopted.

## Addendum 2026-12-09 (master continuation) — transport/streaming reassessment

Prompted by R-1/R-2/R-A1 (session-URL pinning, streaming downloads), two candidates
were re-checked against current requirements (registry metadata inspected):
`sindresorhus/got` 16.2.0 (MIT, maintained 2026-10, 10 deps, engines node>=22) —
**REJECT**: engines break the Node-20 CI matrix, and replacing the shared pinned
transport (`src/network/ssrfGuard.js` custom-lookup pinning) with a general HTTP
client would regress the F-2 contract for no capability AME lacks.
`nodejs/undici` 8.14.1 (MIT, engines >=22.19) — **REJECT**: same engine conflict,
and Node 22's global fetch already embeds undici; no adoption surface.
Streaming-to-file uses Node core streams/fs only. No other donor gap was revealed
by this cycle; all prior register decisions stand unchanged.

## Addendum 2026-12-09 (v3.1) — SSRF transport / bounded-streaming reassessment

`azu/request-filtering-agent` 3.3.1 (MIT; GitHub azu/request-filtering-agent,
pushed 2026-12-07; engines node>=20; sole runtime dep ipaddr.js) — actual source
inspected (`src/request-filtering-agent.ts`): http/https Agents validating every
lookup result via ipaddr.js ranges (+2000::/3 unicast correction, IPv4-compatible
notation rewrite), direct-IP validation in createConnection. **REFERENCE ONLY**:
AME's pinned lookup is stricter (rejects if ANY resolved address is non-public,
hands net.connect exactly the validated address, fresh connection per request —
no agent pool/keep-alive filter bypass as documented in the candidate's own
filter contract), and Agents cannot integrate with undici global fetch, so
adoption would require migrating providers off fetch for a weaker guarantee.
`sindresorhus/ky` 2.2.0 and `lupomontero/psl` 1.15.0 assessed in the v3 cycle
(ky: engines>=22 + no pinning capability; psl: exact-host policies need no
public-suffix data) — rejections stand. `indutny/node-ip` 2.0.1 rejected
(stale 2024, parse-only, no pinning/classification seam). Node core +
ssrfGuard remain the superior seams; no dependency added.

## Addendum 2026-12-09 (v3) — search/host-validation seam reassessment

Candidates inspected at primary sources (registry metadata + package.json read):
`sindresorhus/ky` 2.2.0 (MIT, maintained 2026-10-09, zero deps, engines node>=22) —
**REJECT**: engines break the Node-20 CI matrix, and ky is a fetch-API wrapper
(retry/hooks) offering no DNS pinning — AME's ssrfGuard pinned transport is the
superior seam for bounded streaming (Node core streams, already implemented).
`lupomontero/psl` 1.15.0 (MIT, modified 2024-12-02, dep punycode) —
**REJECT**: public-suffix parsing would weaken exact-host allowlists
(Pixabay/Pexels) if used to derive suffixes; exact sets need no PSL data.
No adoption; Node-core + ssrfGuard retained for bounded streaming, exact-host
validation, and pinned transport. Pexels exact hosts {images.pexels.com,
player.vimeo.com} remain grounded in official API documentation examples
(photograph src.* and video_files[].link), fetched and recorded this cycle.

## Addendum 2026-12-11 — publication fixed-endpoint transport (R-3)

Prompted by R-3 (Facebook/TikTok/YouTube fixed credential-bearing endpoints
still using raw global fetch), the transport seam was reassessed against the
standing register. No new candidate was adopted and no prior investigation was
repeated: `got` (Node>=22 engines vs CI Node 20; would replace the pinned
contract), `undici` (Node>=22.19; already embedded in the runtime fetch this
codebase deliberately does not use unpinned), `ky` (Node>=22; no DNS-pinning
capability), `psl` (exact-host allowlists need no public-suffix derivation),
and `request-filtering-agent` (reference only; agent-pool filter bypasses and
undici incompatibility) all remain **REJECTED** for the reasons recorded
above. The required capability — DNS-pinned connections, manual redirects so a
3xx can never re-send a credential or body, and branded-transport fail-closed
resolution — already exists in `src/network/ssrfGuard.js` (Node core
`http`/`https` + custom `lookup`); R-3 extended its use to the fixed endpoints
rather than adding a dependency. Selective adoption was therefore not justified
for this seam: there was no unresolved capability gap for a donor to fill.
The remaining raw-fetch surfaces are tracked as R-4 in
`AME_OPERATIONAL_BLOCKER_EXECUTION_REGISTER.md`; they are a test-migration
task on the existing seam, not a donor gap.

## Addendum 2026-12-11 (R-4) — SSRF transport candidates inspected at source

Registry search (`ssrf dns pinning`, 2026-12-11) surfaced two candidates not in
the prior register; both were inspected at source (npm registry metadata +
GitHub source), not README claims alone.

- **`jonathanong/ssrf-guard` 2.2.0** (MIT; created 2026-05-24, single
  maintainer, rapid 0.1→2.2 churn; deps `undici ^8.13.1` + `ipaddr.js ^2.5.0`;
  `engines.node >=24`). Source inspected: `src/node/safe-fetch.mts` — validates
  and pins per hop via an undici `Agent` dispatcher, but **follows redirects
  by default (max 10)**, stripping only named credential headers cross-origin
  (custom headers such as `x-goog-api-key` are forwarded unless the caller
  lists them in `crossOriginStripHeaders`). **REJECT:** Node >=24 excludes both
  AME runtimes (local Node 22, CI Node 20); redirect-following contradicts
  AME's never-follow credential policy (manual redirects + provider-specific
  3xx classification, incl. YouTube protocol-308); undici adoption would
  replace the pinned-transport contract (the same ground as the standing
  `undici` rejection); young/high-churn maintenance. No capability gap: AME's
  `ssrfGuard` already pins, validates every resolved address, and is stricter
  (any-non-public-address refusal, branded-transport contract).
- **`y-mehta/ssrf-req-filter` 1.1.1** (MIT; last published 2024-05-11, single
  maintainer; dep `ipaddr.js ^2.2.0`; axios/`node-fetch` http(s) Agent filter,
  implementation inspired by `welefen/ssrf-agent`). **REJECT:** same Agent-pool
  seam class as the already-assessed `request-filtering-agent` (REFERENCE
  ONLY) — pooled-filter bypass surface, incompatible with undici global fetch,
  axiomatic downgrade from AME's per-request exact-address pinning; stale
  (no release in >18 months at inspection) with thin test evidence.

Other seams required by the R-4 mandate were re-checked against existing
implementations and prior decisions, with no new gap found: streaming byte
limits and atomic temp-file promotion are already implemented in Node core
(R-A1/R-B1, incremental SHA-256 + atomic rename); provider integration testing
already uses branded injected transports plus real loopback-socket suites
(adding an HTTP-interception library such as nock would bypass the pinned
transport under test and weaken that evidence); media provenance/C2PA was
assessed in the 18-domain programme (no suitable seam); workflow/failure
recovery remains the repository's own gate launcher (`run-gate-128.mjs`).
Standing rejections (`got`, `undici`, `ky`, `psl`, `request-filtering-agent`)
were not reopened: no new evidence changes their recorded grounds. No
dependency added; no donor code adopted this cycle.

Verification-cycle note (2026-12-11, R-4 independent verification): the full
outbound-network inventory found no remaining transport capability gap — no
undici/axios/got/node-fetch/SDK surface exists in `src/`, `scripts/` or
`package.json`, and the only HTTP implementation is AME's own pinned
`ssrfGuard`. No new donor investigation was triggered this cycle; the
`ssrf-guard`/`ssrf-req-filter` rejections above and all standing rejections
stand unreopened.

## Addendum 2026-12-11 (completion sprint) — fault-injection seam

- **`nock/nock` 15.0.7** (MIT; engines `node >=22.20.0`; sole runtime dep
  `@mswjs/interceptors ^0.45.14`; registry metadata + interceptor mechanism
  inspected) — **REJECT.** Node 20 CI incompatibility (same ground as got/
  undici/ky); more importantly it intercepts below the transport under test,
  which would weaken AME's existing evidence model (branded injected doubles
  for contract behaviour + real loopback-socket suites through the actual
  pinned transport for redirect/DNS/socket behaviour). No fault-injection gap
  exists that nock would fill without reducing evidence quality.
- All other seams re-checked this cycle against current code: streaming/
  atomic-file (Node core, R-A1/R-B1), media QC (vendored vidlint/smartcrop +
  JEMA diagnostics), provenance (C2PA assessed in the 18-domain programme —
  no seam), workflow/recovery (repository gate launcher + D6 Rev3 procedure).
  No new candidate adopted; no dependency added. Web search was unavailable
  during this cycle (HTTP 402 from the search integration); registry/GitHub
  source fetches were used instead, and no claim of exhaustive current-GitHub
  coverage is made beyond the seams inspected above.

## Status classification (2026-12-11)

To keep the record accurate about evidence depth per candidate:

- **Source-inspected (actual code read):** `azu/request-filtering-agent`
  (`src/request-filtering-agent.ts`); `jonathanong/ssrf-guard`
  (`src/node/safe-fetch.mts` + repo tree); `rss-parser` (deep inspection +
  differential run, oracle only); `whitequark/ipaddr.js` (SpecialRanges
  tables executed differentially against AME's classifier — oracle use).
- **Registry-inspected (npm metadata/package.json/README, no full source
  read):** `sindresorhus/got`, `nodejs/undici`, `sindresorhus/ky`,
  `lupomontero/psl`, `sindresorhus/is-ip`, `indutny/node-ip`,
  `y-mehta/ssrf-req-filter`, `nock/nock`.
- **Fully investigated (source + metadata + compatibility/security/tests):**
  `request-filtering-agent`, `ssrf-guard`, `rss-parser`, `ipaddr.js` above;
  the 2026-11-29 JEMA and YouTube-Bulk-Uploader ports (source pinned by
  commit, tests inspected).
- **Adopted (code or concepts in tree, attributed in `THIRD_PARTY_NOTICES.md`):**
  JEMA-derived QA diagnostics (ported concepts); YouTube-Bulk-Uploader
  ledger/reconciliation concepts (ported algorithms); `ipaddr.js` boundary
  vectors as a test oracle only (no runtime dependency, no shipped code);
  previously vendored vidlint/smartcrop and kokoro-js per earlier entries.
- **Rejected:** everything else recorded above; rejections stand unless new
  evidence justifies reopening (none did this cycle).
- **Incomplete discovery:** web *search* was unavailable during the December
  cycles (HTTP 402 from the search integration). Discovery therefore relied
  on the npm registry search API, direct GitHub raw/API fetches, and the
  standing 18-domain programme — **not** exhaustive current-GitHub coverage.
  Areas where discovery is accordingly thinnest: media orchestration/QC and
  workflow/failure-recovery donor ecosystems beyond the already-assessed
  candidates. No dependency was added on incomplete evidence.
