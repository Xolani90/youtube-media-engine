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
