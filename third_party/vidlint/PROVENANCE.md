# vidlint (vendored)

- Upstream: https://github.com/ai2922/vidlint (MIT, see LICENSE)
- Version: 0.1.0, commit 219871459abb624984041186b6772f302038955b (2026-10-02)
- Vendored: `src/` unmodified except `src/mcp/` removed (MCP server not needed) and the
  fail-closed audio change recorded below.
- Zero npm dependencies; requires ffmpeg + ffprobe on PATH (or VIDLINT_FFMPEG / VIDLINT_FFPROBE).

## Local modification (2026-11-29, audit finding AUD-008)

The upstream audio path treated a crashed or signal-killed ffmpeg as a clean
result, so a render could pass QC without any usable audio analysis. The
following files were edited in place; the upstream code and the MIT licence
text in `LICENSE` are otherwise unchanged and the copyright remains ai2922's.

- `src/ffmpeg.mjs`
  - `runCapture` now returns ffmpeg's real `code` (including `null` on signal
    termination), returns `signal`, and supports an optional `timeoutMs` that
    rejects with `FFMPEG_TIMEOUT`.
  - `runAudioFilter` rejects with `FFMPEG_FAILED` when ffmpeg exits non-zero or
    is terminated by a signal, instead of returning its stderr as if it were a
    complete result.
- `src/checks/audio.mjs`
  - `analyzeAudio` rejects with `FFMPEG_FAILED` when a zero-exit run produced no
    usable, summary-scoped `ebur128` loudness/peak value; early progress lines
    are not accepted as a substitute for the final `Summary:` block.
  - Accepts an optional test seam (`runner`, `timeoutMs`).
- `src/lint.mjs`
  - A failed required audio analysis (`FFMPEG_FAILED` / `FFMPEG_TIMEOUT`) is
    recorded as an error-severity `audio-analysis-failed` defect, so
    `summary.passed` is false rather than the report silently passing.

Re-vendor from upstream and re-apply this change (with a regression test) if the
vendored copy is refreshed. Do not edit other vendored files in place.
