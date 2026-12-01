# AME Narration Benchmark — 2026-11-29

## Boundary

The configured local `.env` uses `NARRATION_PROVIDER=espeak-ng`; no provider/model change was made. The benchmark calls the real `synthesizeNarration()` in `src/media/narration.js` with `{ mode: 'espeak-ng' }`, measures wall time with `performance.now()`, and measures output duration with the real `probeDurationSeconds()` (ffprobe). No network, model download, credential or paid service is involved.

- eSpeak NG: `eSpeak NG text-to-speech: 1.52-dev` (`C:\Program Files\eSpeak NG`).
- FFmpeg/ffprobe: `ffmpeg version 9.0.2-full_build-www.gyan.dev`.
- Machine: 2-core Intel Celeron N4020, ~4.109 GB RAM, Windows 11 build 26200.

## Results (3 runs per sample)

| Sample | Chars | Wall s (3 runs) | Audio duration s | RTF (wall / audio) | WAV bytes | Provider / fallback |
|---|---:|---|---:|---|---:|---|
| short | 90 | 0.448, 0.417, 0.409 | 5.382 | 0.0832, 0.0775, 0.0760 | 237,410 | `espeak-ng` / none |
| representative | 381 | 0.439, 0.365, 0.401 | 21.696 | 0.0202, 0.0168, 0.0185 | 956,846 | `espeak-ng` / none |
| long (prior 2,300-character reference length) | 2,300 | 0.686, 0.917, 0.921 | 131.450 | 0.0052, 0.0070, 0.0070 | 5,796,986 | `espeak-ng` / none |

Raw output: `C:\Users\xolan\AppData\Local\Temp\opencode\ame-narration-benchmark-20261129.json`. All runs exited 0 and produced identical deterministic output sizes for each sample. A separate process-level measurement of the same engine showed peak working set ~9.5–9.9 MB and CPU ~0.17–0.20 s per short/representative run.

## Interpretation and limits

- The configured espeak-ng path is far faster than real time on this hardware even at the 2,300-character reference length (~0.7–0.9 s for ~131 s of audio).
- This does **not** benchmark Kokoro. The real Kokoro test remains opt-in (`KOKORO_REAL_TEST=1`) and was skipped to avoid a model download and provider change; the skip is pre-existing, not added by this work.
- The earlier report's Kokoro q8 estimate (~4.5× slower than real time, ~11.4 min for 2,300 characters, possible first-run download) was not re-measured and is not used to justify any timeout change.
- `NARRATION_PROVIDER=kokoro` remains strict (failure raises `NARRATION_FAILED`); `auto` is the only recorded-fallback mode. No silent fallback was introduced.
