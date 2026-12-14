# Third-party notices

Only components that ship with or are fetched by the engine's own runtime are listed.

## Kokoro TTS narration worker (optional)
| Component | Version | License | Source |
|---|---|---|---|
| kokoro-js | 1.2.1 | Apache-2.0 | https://github.com/hexgrad/kokoro (npm: kokoro-js) |
| @huggingface/transformers (dep of kokoro-js) | 3.8.1 | Apache-2.0 | npm |
| phonemizer (dep of kokoro-js) | 1.2.1 | Apache-2.0 | npm |
| onnxruntime-node (dep of transformers.js) | see package-lock.json | MIT | npm |
| Kokoro-82M ONNX model weights | onnx-community/Kokoro-82M-v1.0-ONNX (fetched from the `main` revision, not pinned; observed at commit 1939ad2 on 2026-10-20) | Apache-2.0, declared in that repository's own README front matter (`license: apache-2.0`, `base_model: hexgrad/Kokoro-82M`). The original hexgrad/Kokoro-82M card also declares Apache-2.0. The conversion repository has no separate LICENSE file and no conversion-specific notice | Hugging Face |

Used via `src/media/kokoroWorker.js`, a child process called by `src/media/narration.js`. Licenses for the npm packages were read from their installed `package.json` files.

**Model download (first use only):** the q8 ONNX model and tokenizer files are fetched from `huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX` into the Hugging Face transformers.js cache (default: inside `node_modules/@huggingface/transformers/.cache` on Node). Nothing else is downloaded.

## Scene-relevance ranker worker (SigLIP; isolated proof, not wired into the pipeline)
| Component | Version | License | Source |
|---|---|---|---|
| @huggingface/transformers | 3.8.1 | Apache-2.0 (LICENSE and package.json read from the 3.8.1 tag) | npm / https://github.com/huggingface/transformers.js |
| google/siglip-base-patch16-224 (base model) | n/a | Apache-2.0 as declared in the model page header; no separate LICENSE file in the repo | Hugging Face |
| Xenova/siglip-base-patch16-224 (ONNX conversion: quantized vision and text models, tokenizer and processor files) | n/a | **No license declared** in the repo README front matter or file list. Treated as a derivative of the Apache-2.0 base model. **Pending owner decision**: accept on that basis, self-convert with Optimum, or obtain license metadata from the conversion's author. | Hugging Face |

Used via `src/media/sceneRelevanceWorker.js`, a child process called by `src/media/sceneRelevance.js`. The worker loads the model from a local directory only (remote model access disabled); it never downloads weights. Scores rank candidate images against scene text; they are not a rights, factual or safety check. Not independently re-verified: the legal reading that the base model's license covers the third-party ONNX files.

Pinned artifacts (verified 2026-10-10): Xenova/siglip-base-patch16-224 at revision 4649052661e53c7000355844105f8a1792088239. onnx/text_model_quantized.onnx SHA-256 AD0329B1F35ACC66D8953FF2559CE358DA8EB0A7011794CF951523D63A4DBCE2; onnx/vision_model_quantized.onnx SHA-256 EF14A954F3D57E1806666432BD9785004C1DC27100AA260EEE0CB0F10A5DE058. Both match the X-Linked-ETag Hugging Face reports for that revision. This pins the files that were tested; it is not a license determination.

## espeak-ng (fallback narration)
Invoked as an external CLI (GPL-3.0-or-later); not bundled or linked into this repository.

## FFmpeg and ffprobe (rendering, motion, caption burn-in, media QA)
Invoked as external CLIs (`src/media/render.js`, `motion.js`, `qaWorker.js`); not bundled, linked or redistributed by this repository. The licence is that of the build installed on the host, not of this repository:
- Local proofs ran on the Windows "full" build 9.0.2 from gyan.dev, configured with `--enable-gpl --enable-version3`, so that build is GPL-licensed (version 3). Confirm the exact terms with `ffmpeg -L`.
- The CI job installs `ffmpeg` from the Ubuntu package archive; its licence is that of the distribution package and has not been independently verified here.

Anyone who redistributes an FFmpeg binary together with this engine takes on that build's licence obligations. Merely invoking an externally installed `ffmpeg` does not.

## whisper.cpp (optional ASR caption timing; off by default)
| Component | Version | License | Source |
|---|---|---|---|
| whisper.cpp | operator-supplied (recorded in the transcript artifact via `WHISPER_CPP_VERSION`) | MIT, verified 2026-10-20 from the LICENSE file at https://github.com/ggml-org/whisper.cpp ("Copyright (c) 2023-2026 The ggml authors") | https://github.com/ggml-org/whisper.cpp |

Invoked as an external CLI by `src/media/asrWorker.js` only when `ASR_PROVIDER=whisper.cpp` and `WHISPER_CPP_MODEL` are set. The engine reads the model from a local path and downloads nothing. The licence of the model weights the operator supplies is not recorded here and is the operator's to verify.

## Thumbnail canvas worker (primary thumbnail renderer; FFmpeg is the fallback)
| Component | Version | License | Source |
|---|---|---|---|
| @napi-rs/canvas | 1.0.10 (exact pin) | MIT (npm metadata and repo LICENSE file) | https://github.com/Brooooooklyn/canvas (npm: @napi-rs/canvas) |
| @napi-rs/canvas-<platform> prebuilt binaries | 1.0.10 | MIT (npm metadata) | npm; bundle Google Skia (BSD-3-Clause per skia.org; not independently re-verified from the binaries) |
| DejaVu Sans Bold (bundled font) | see assets/fonts/LICENSE-DejaVu.txt | DejaVu/Bitstream Vera license | already bundled |

Used via `src/media/thumbnailCanvasWorker.js`, a child process called by `src/media/thumbnail.js`. No network access, no image loading, no system fonts. Set `THUMBNAIL_RENDERER=ffmpeg` to bypass it.

## JEMA-derived media QA diagnostics (ported, not copied)

Two diagnostic concepts were ported (not copied verbatim) from the MIT-licensed `JEMA-Software-Ltd/faceless-video-pipeline` repository (qc.py: `check_single_colour`, `check_filesize`), into `src/media/qaWorker.js`.

| Component | License | Source |
|---|---|---|
| faceless-video-pipeline (JEMA Software Ltd) | MIT (Copyright (c) 2026 JEMA Software Ltd) | https://github.com/JEMA-Software-Ltd/faceless-video-pipeline |

The original implementation is Python (Pillow + FFmpeg); the port is a Node.js reimplementation using existing FFmpeg infrastructure. Required MIT notice retained. Diagnostic-only; not enforced.

## vidlint (vendored, enforced video QC)
| Component | Version | License | Source |
|---|---|---|---|
| vidlint | 0.1.0, commit 219871459abb624984041186b6772f302038955b (2026-10-02) | MIT (Copyright (c) 2026 ai2922; full text in `third_party/vidlint/LICENSE`) | https://github.com/ai2922/vidlint |

Vendored under `third_party/vidlint/` (`src/` otherwise unmodified; the unused `src/mcp/` server was removed). One local deviation is recorded in `third_party/vidlint/PROVENANCE.md`: the audio-analysis path was changed to fail closed on a non-zero/signal-terminated ffmpeg, a timeout, or a run with no usable ebur128 summary, so a failed required analysis cannot pass QC. Zero npm dependencies; it invokes the host's ffmpeg/ffprobe. Adapted by `src/media/videoQc.js` and `src/media/videoQcGate.js`: the gate is fail-closed, binds every verdict to the analysed file's SHA-256, and enforces `VIDEO_QC=enforce` for both long-form and short-form renders. Required MIT notice retained.

## Smartcrop (vendored and adapted)

| Component | License | Source |
|---|---|---|
| smartcrop.js v2.0.5 | MIT (Copyright (c) 2016 Jonas Wagner; header Copyright (C) 2018 Jonas Wagner) | https://github.com/jwagner/smartcrop.js (commit 027c207e58b969f741e845d24ad888ba3279bb8e) |

Vendored into src/media/vendor/smartcrop.cjs and adapted in src/media/saliencyCrop.js / src/media/saliencyCropWorker.js. Used only as a local image-analysis helper via @napi-rs/canvas. No network access. Smartcrop is a framing proposal only; it provides no subject detection or subject-retention guarantee. Required MIT notice retained.

## ipaddr.js special-range cross-check (donor oracle; not shipped)

| Component | Version | License | Source |
|---|---|---|---|
| ipaddr.js | 2.5.0 (npm integrity sha512-aq+t5NAc+cS6rZQQVWC2x98CPqGtKKTMDd4Gaodv0wShnItdKg/51djkGJ1hqH+Oy0ivDftCbSLCQob8zso01w==; evaluated from the registry tarball, SHA-1 7d4b6c39f9392fb61cf807de6e425e22c10e061f) | MIT (Copyright (C) 2011-2017 whitequark) | https://github.com/whitequark/ipaddr.js |

Not a runtime dependency and no donor code is shipped: the IPv4/IPv6 `SpecialRanges` tables in ipaddr.js 2.5.0 were used once (2026-12-09) as an independent differential oracle against AME's own `src/network/ssrfGuard.js` classifier over a 95-address boundary corpus. The boundary test vectors derived from that comparison (including the recorded intentional divergences: embedded-IPv4 judgement for mapped/translated/NAT64 forms, refusal outside `2000::/3`, wholesale refusal of `2001::/23`, and IANA-global AS112/AMT anycast left public) are pinned in `tests/unit/ssrf-pinned-transport-local.test.js` ("donor cross-check"). AME's classifier itself is an original implementation over Node's `net` validation; ipaddr.js was rejected as a runtime dependency because AME's fail-closed policy is stricter than the donor's named-range defaults and a second parser would duplicate `net.isIPv6` validation without changing any verdict. Required MIT notice retained:

```text
Copyright (C) 2011-2017 whitequark <whitequark@whitequark.org>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## YouTube Bulk Uploader upload-ledger concepts (ported, not copied verbatim)

| Component | License | Source |
|---|---|---|
| gsanders300/Youtube-Bulk-Uploader | MIT (Copyright (c) 2026 Geoff Sanders) | https://github.com/gsanders300/Youtube-Bulk-Uploader (commit ef4757d95ed95de5d94ec763da0d4030f776206e) |

The durable-attempt ledger, success immutability, request-signature-bound resumable sessions, exact-version identity and provider-confirmation discipline were adapted from `src/youtube_bulk_uploader/state.py`, `src/youtube_bulk_uploader/uploader.py` and `tests/test_reliability.py` into `src/publication/uploadLedger.js` and `src/publication/reconciliation.js`. AME-specific changes: SHA-256 artifact identity, use of the existing SQLite storage driver, no OAuth/HTTP/CLI code, no privacy default, no automatic retry. Ledger hits are evidence only and never authorize publication, bypass Gate 2/rights checks, transition lifecycle state or retry an AMBIGUOUS attempt. Tests: `tests/unit/publication-upload-ledger.test.js`, `tests/integration/publication-reconciliation.test.js`, `tests/integration/publication-reconciliation-cli.test.js`. Operator access is via `scripts/reconcile-publication.js` (read-only list plus explicit-evidence apply; no provider call or auto-retry).

Full MIT notice:

```text
MIT License

Copyright (c) 2026 Geoff Sanders

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Google News URL decoder concepts (wrapper resolution, adapted)

- Upstream concepts: `dariandanciu/google-news-url-decoder` (MIT License;
  zero-dependency Node implementation inspected 2026-12-14), cross-checked
  against `SSujitX/google-news-url-decoder` (MIT).
- Mechanism adapted (reimplemented, not vendored): since mid-2024 Google
  News RSS article links are opaque `/rss/articles/` tokens; the article
  redirect page embeds `data-n-a-sg` / `data-n-a-ts` parameters which,
  posted with the article id to Google's internal `Fbv4je` batchexecute
  RPC, return the publisher URL. AME's implementation
  (`src/providers/research/GoogleNewsRssSearchProvider.js`) runs this on
  AME's pinned SSRF transport only, with byte caps, timeouts, manual
  redirects, a per-result attempt bound, and fail-closed per-item
  exclusion; it is opt-in per provider instance and enabled only on the
  no-key default path in `src/index.js`.
- Licence: MIT (see upstream repository LICENSE). No donor code is
  copied verbatim; no dependency was added.
