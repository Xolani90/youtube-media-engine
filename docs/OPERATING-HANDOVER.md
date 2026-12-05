# AME — Operating Handover Guide

**Repository:** `C:\Users\xolan\dev\youtube-media-engine`
**Branch:** `feat/video-qc-gate`
**HEAD:** `a885fff913473a3342c930868720ab1a5b1457d5`
**Status:** local simulation validated, including a repository-owned 600 s long-form acceptance. **Not production-ready and not live-publishing-ready.**
**Updated:** 2026-12-05

## A. Scope and status

AME is an evidence-backed media production engine (Discovery → Research → Brief → Script → Fact-check → Originality → Quality gate → Production → Rights → Media → Publication). It is a Node.js (>= 20) application using SQLite via `better-sqlite3`, `ffmpeg`/`ffprobe` for media, and `espeak-ng` (default acceptance path) or optional Kokoro for narration.

Default operating mode is simulation: `RUN_MODE=SIMULATION`, `AUTONOMOUS_ENABLED=false`. Publication is disabled unless a matching entry exists in `config/authorized_external_actions.json`, which is empty by default.

**Local simulation** means: the real pipeline runs against a disposable SQLite database and locally generated media, with no network publication, no paid providers and no external upload. **Live publishing** means an actual upload/schedule to a platform; it is disabled, untested and out of scope for this handover.

## B. Prerequisites and local tools

Verified on this host:

| Tool | Verified version |
|---|---|
| Node.js | `v22.23.3` (project requires `>=20`) |
| npm | `10.9.9` |
| ffmpeg / ffprobe | `9.0.2-full_build` on `PATH` |
| espeak-ng | `1.52-dev` on `PATH` |
| Shell | Windows PowerShell |

`ffmpeg`, `ffprobe` and (for the default acceptance path) `espeak-ng` must be installed and resolvable on `PATH` before running media production. Kokoro is optional and is **not** required for the acceptance harness, which pins `NARRATION_PROVIDER=espeak-ng`.

## C. Clean installation

From the repository root:

```powershell
npm ci
```

This installs from `package-lock.json` only. A clean `npm ci` in a throwaway directory installs 103 packages, including working native `better-sqlite3` and `@napi-rs/canvas` binaries. Do not use `npm install` for reproducible validation.

## D. Simulation configuration

Configuration is read from environment variables and an optional repository-root `.env` (loaded by `src/config/index.js` via `process.loadEnvFile`). Never commit `.env`; the template is `.env.example`.

Safe values for local simulation:

| Variable | Value |
|---|---|
| `RUN_MODE` | `SIMULATION` |
| `AUTONOMOUS_ENABLED` | `false` |
| `NARRATION_PROVIDER` | `espeak-ng` (acceptance) |
| `VIDEO_QC` | `enforce` |
| `ALLOW_PAID_PROVIDERS` | `false` |
| `MAX_DAILY_SPEND` / `MAX_MONTHLY_SPEND` | `0` |

`src/config/index.js` defaults `RUN_MODE` to `SIMULATION` and `AUTONOMOUS_ENABLED` to `false` when unset.

## E. Chunked rendering

Long-form rendering is chunked and resumable by default:

| Variable | Default | Meaning |
|---|---|---|
| `RENDER_CHUNKED` | `on` | `off`/`0`/`false`/`none` disables chunking |
| `RENDER_CHUNK_SECONDS` | `60` | Target chunk length; the tail chunk is shorter |
| `FINISH_PROFILE` | `cinematic` in production | Acceptance pins `off` for a deterministic run |

Chunks live under a per-render `.render-chunks-<key>/` directory with `manifest.json`. Each manifest entry is bound to the render spec, encoder settings and chunk length, and is re-validated by SHA-256, duration, resolution, frame rate and codec before reuse. A corrupt or incompatible chunk is re-rendered; valid chunks and motion clips are preserved after a failure so an interrupted run resumes.

## F. Acceptance command

The repository-owned harness produces a real, synthetic long-form artefact through the production and media pipelines and writes reviewable evidence:

```powershell
node scripts/produce-longform-acceptance.mjs --seconds 600 `
  --evidence-dir "$env:TEMP\ame-acceptance-600s"
```

Options:

- `--seconds <n>` — target narration duration; default `600`, allowed `4`–`3600`.
- `--evidence-dir <d>` — evidence output directory; **must be outside the repository**.
- `--work-dir <d>` — reuse a previous work directory to resume.
- `--assets <n>` — synthetic asset count (default `12`).
- `--asset-mode <m>` — `video_clip` (default) or `still`.

Before rendering, the harness validates Node, `ffmpeg`, `ffprobe`, `espeak-ng`, required source files, the lockfile and an empty external-action list. It then forces a simulation, non-autonomous, QC-enforcing, no-paid-provider environment, uses a disposable SQLite database under the work directory, and **never** uses `data/media-engine.db`. It exits nonzero if production or any acceptance criterion fails.

Acceptance criteria for a 600 s run: duration 8–12 minutes, at least 1280×720, H.264 video, AAC audio, clean full decode, Video QC verdict `PASS`/`WARN` with zero blocking findings, true peak below −0.1 dBFS, and preserved chunk evidence.

## G. Resume procedure

Rerun with the same work directory:

```powershell
node scripts/produce-longform-acceptance.mjs --seconds 600 `
  --evidence-dir "$env:TEMP\ame-acceptance-600s" `
  --work-dir "$env:TEMP\ame-acceptance-600s\run-<id>"
```

The disposable database, narration, motion clips and validated chunks are reused. Invalid or incompatible chunks are re-rendered rather than trusted.

## H. Final QC validation

Independent whole-video QC (read-only):

```powershell
node scripts/video-qc.mjs "<path>\final.mp4" --profile long_form --json "<path>\video-qc.json"
```

Exit code `0` means the QC gate passed. `enforce` makes blocking findings fail the media pipeline; diagnostic findings are reported separately.

## I. Evidence retention

A successful acceptance run keeps the evidence **outside** the repository. The harness copies the original chunk manifest and a normalised chunk index into `<evidence-dir>\render\` **before** the pipeline's ordinary cleanup removes the chunk directory. Retained evidence includes:

- `final.mp4`, `ffprobe.json`, `decode.json`, `video-qc.json`
- `render\chunk-manifest.json` (original manifest), `render\chunks.json` (per-chunk SHA-256, bounds, status)
- `render-spec.json` (render specification and checksum)
- `media-qa.json` (diagnostic), `evidence.json` (summary), `console.log`

Evidence is written without credentials or private environment values. Do not commit generated evidence.

## J. Media QA status

`media-qa.json` is **diagnostic only** and never authorises publication. It reports `COMPLETE` only when every measurement ran successfully. If a measurement cannot complete (for example a timeout), the report is `INCOMPLETE` with an explicit `unavailable` reason; it is never silently reported as `PASS`.

On the verified 596 s clean-checkout run, Media QA reported `INCOMPLETE` with `single_colour: VFR_OR_INCONSISTENT_TIMELINE`. The strict single-colour verifier requires a perfectly uniform decoded-frame tick delta. Stream-copy concatenation of 11 independently encoded chunks produces a 508-tick delta instead of 512 at 4 of 11 boundaries (4/12288 s ≈ 0.33 ms early). All 14,306 frames decode, the duration and frame count are correct, and Video QC passes; this is a sub-millisecond assembly-timing artefact, not a playback defect.

A separate, genuine bug was fixed: the decoded-frame count (which decodes the whole stream) was given the 30 s metadata-probe budget, while it measured 59 s on the 596 s artefact. It now uses the analysis budget. That fix removed a misleading `TIMEOUT` but does not by itself make the single-colour scan uniform.

This does **not** affect local release acceptance: Video QC is the blocking gate and passed. Media QA remains a diagnostic, and `INCOMPLETE` is reported honestly. Converting it to `PASS`, bypassing the check, or weakening its rules is not permitted; frame-aligning the assembly is a separate change.

## K. Testing

Focused media tests:

```powershell
node --import ./tests/helpers/pin-narration-espeak.mjs --test --test-timeout=600000 `
  tests/unit/media-chunked-render.test.js tests/unit/media-mux-loudnorm.test.js `
  tests/unit/media-render-concat.test.js tests/unit/media-qa-worker.test.js
```

Full suite: `npm test` (long-running; ~76 min on this hardware). Do not claim a suite was rerun unless it was actually executed.

## L. Known limitations

- Live publication, scheduling and external upload are disabled and unverified.
- Real-network provider behaviour and live ingestion are unverified.
- The acceptance harness uses synthetic `video_clip`/`still` assets; it validates mechanics and QC, not editorial quality.
- Kokoro narration requires a model download and is not on the verified acceptance path.
- Full 600 s acceptance is hardware-bound; chunking bounds each individual encode but the end-to-end run still takes tens of minutes on a 2-core host.
- Media QA is diagnostic; it does not replace Video QC. Chunked long-form currently reports `single_colour` as `INCOMPLETE` (`VFR_OR_INCONSISTENT_TIMELINE`) because stream-copy chunk boundaries are not frame-exact; this is non-blocking.

## M. Safe operating rules

- Keep `RUN_MODE=SIMULATION` and `AUTONOMOUS_ENABLED=false` unless the owner explicitly authorises otherwise.
- Keep `config/authorized_external_actions.json` empty unless a specific action is approved.
- Never run production against `data/media-engine.db`; use a disposable database.
- Never commit `.env`, credentials, databases or generated evidence.
- Do not stage, commit, push, merge or deploy without explicit owner approval.
- Do not weaken fact-check, originality, quality-gate, rights, QC, checksum or authorisation controls.
