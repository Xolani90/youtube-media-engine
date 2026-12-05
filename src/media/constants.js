// Real Media Production v1 — the smallest end-to-end vertical slice from
// an existing production_manifest_v1 (Production MVP) to a real,
// validated .mp4. Media owns this vocabulary; it is not shared with or
// imported from Production, Quality Gate, Fact-Check, or Originality.
//
// This stage does NOT transition content_versions.state. By the time a
// `productions` row exists, Production MVP has already transitioned the
// content_version to PRODUCED (its one legal forward step from
// PRODUCTION_READY). Media Production runs downstream of that, consuming
// the shipped production_manifest_v1 as its authoritative input; it
// never re-enters or re-drives the ContentStateMachine, and introduces
// no new lifecycle state (RENDERING/RENDER_FAILED are deliberately not
// added — see docs discussion). Failure at any internal step simply
// leaves content_version.state exactly as Production MVP already set it
// (PRODUCED) — there is no state to "leave unchanged" beyond that,
// because Media Production was never the thing that owned the
// transition in the first place.

export const MEDIA_STAGE = 'MEDIA_PRODUCTION';

export const OUTCOME = Object.freeze({
  STRUCTURAL_FAILURE: 'STRUCTURAL_FAILURE',
  NOT_YET_PRODUCED: 'NOT_YET_PRODUCED',
  ASSET_RIGHTS_BLOCKED: 'ASSET_RIGHTS_BLOCKED',
  ASSET_CHECKSUM_MISMATCH: 'ASSET_CHECKSUM_MISMATCH',
  NO_VISUAL_ASSETS: 'NO_VISUAL_ASSETS',
  NARRATION_FAILED: 'NARRATION_FAILED',
  NARRATION_PROVIDER_FALLBACK: 'NARRATION_PROVIDER_FALLBACK',
  RENDER_FAILED: 'RENDER_FAILED',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  ALREADY_RENDERED: 'ALREADY_RENDERED',
  QUARANTINED: 'QUARANTINED',
  RENDERED: 'RENDERED',
  // Short-form derivative production only: no valid bounded segment
  // exists within SHORT_FORM_RENDER_DEFAULTS.MAX_DURATION_SECONDS (e.g.
  // the source's very first caption/visual segment already exceeds the
  // cap) -- see shortFormSelection.js. Fails safely; never invented.
  NO_VALID_SEGMENT: 'NO_VALID_SEGMENT',
  // Format selection (formatSelection.js) decided the short-form derivative is
  // not part of this item's delivery: a normal, completed outcome of the
  // short-form stage, not a failure.
  SHORT_FORM_NOT_SELECTED: 'SHORT_FORM_NOT_SELECTED',
  // Format selection found sufficient data to decide that neither delivery
  // format meets minimums; the item is held for review, not retried as a render failure.
  FORMAT_REVIEW_REQUIRED: 'FORMAT_REVIEW_REQUIRED'
});

export const DECISION_LOG_DECISION = Object.freeze({
  STRUCTURAL_FAILURE: 'STRUCTURAL_FAILURE',
  NOT_YET_PRODUCED: 'NOT_YET_PRODUCED',
  ASSET_RIGHTS_BLOCKED: 'ASSET_RIGHTS_BLOCKED',
  ASSET_CHECKSUM_MISMATCH: 'ASSET_CHECKSUM_MISMATCH',
  NO_VISUAL_ASSETS: 'NO_VISUAL_ASSETS',
  NARRATION_FAILED: 'NARRATION_FAILED',
  NARRATION_PROVIDER_FALLBACK: 'NARRATION_PROVIDER_FALLBACK',
  RENDER_FAILED: 'RENDER_FAILED',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  RENDERED: 'RENDERED',
  NO_VALID_SEGMENT: 'NO_VALID_SEGMENT',
  // Optional local ASR (whisper.cpp) outcomes. Neither changes the media
  // outcome: ASR is an additive timing source (see asrWorker.js).
  ASR_TIMESTAMPS_RECORDED: 'ASR_TIMESTAMPS_RECORDED',
  ASR_FAILED: 'ASR_FAILED',
  // Caption worker: ASR-timed captions used, or rejected in favour of the text-estimated fallback.
  CAPTIONS_FROM_ASR: 'CAPTIONS_FROM_ASR',
  CAPTIONS_ASR_FALLBACK: 'CAPTIONS_ASR_FALLBACK',
  // Background music: attached music file absent or mixing disabled -> narration-only render, recorded (never silent).
  MUSIC_UNAVAILABLE: 'MUSIC_UNAVAILABLE',
  // Diagnostic final-video QA (qaWorker.js): evidence only, never changes the media outcome.
  MEDIA_QA_RECORDED: 'MEDIA_QA_RECORDED',
  MEDIA_QA_NOT_RECORDED: 'MEDIA_QA_NOT_RECORDED',
  // Blocking post-render video QC (videoQcGate.js): a blocked render is never promoted; warnings are evidence only.
  VIDEO_QC_BLOCKED: 'VIDEO_QC_BLOCKED',
  VIDEO_QC_RECORDED: 'VIDEO_QC_RECORDED',
  VIDEO_QC_NOT_RECORDED: 'VIDEO_QC_NOT_RECORDED',
  VIDEO_QC_DISABLED: 'VIDEO_QC_DISABLED'
});

// Asset types the renderer will display as a visual frame. Deliberately
// an explicit allowlist, not "everything except a known-audio blocklist"
// — asset_type is unconstrained free text (0007_asset_rights_provenance.sql),
// so an allowlist fails safe: an unrecognized type is excluded from
// visual timing rather than fed into FFmpeg as an image and failing
// unpredictably.
export const VISUAL_ASSET_TYPES = Object.freeze(['image', 'video_clip']);

// Output format defaults for the v1 vertical slice (Owner brief §8).
// 720p, not 1080p: keeps the first real render fast and reliable to
// produce and validate (including in CI/sandboxed environments), while
// still being a conventional, broadly playable video. Trivial to raise
// later — nothing else in this module assumes a specific resolution.
export const RENDER_DEFAULTS = Object.freeze({
  WIDTH: 1280,
  HEIGHT: 720,
  FPS: 24,
  OUTPUT_FORMAT: 'mp4',
  // FFmpeg encoder names (used on the command line).
  VIDEO_ENCODER: 'libx264',
  // Memory bound for the libx264 INTERMEDIATE encodes (motion clips, concat render). x264's default
  // (preset medium) holds a 40-frame lookahead buffer; at 1080x1920 that made a single motion-clip encode
  // peak at 624 MB committed on the 3.8 GB proof machine, where short-form rendering was repeatedly killed
  // under memory pressure (Run 3, 2026-11-07). Measured on Run 3's real short-form inputs (ffmpeg 9.0.2):
  //   motion clip 1080x1920: 624 -> 482 MB, SSIM Y 0.98833 -> 0.98830, PSNR 46.04 -> 45.90 dB (min 42.98 -> 43.42)
  //   motion clip 1280x720:  264 -> 202 MB, SSIM Y 0.97401 -> 0.97516, PSNR 42.41 -> 42.35 dB
  //   short concat render:   547 -> 418 MB, SSIM Y 0.98879 -> 0.98891, PSNR 46.58 -> 46.62 dB, size +3.9%
  // Halving the lookahead costs a little rate-control efficiency; CRF 22 (default 23) buys it back, so quality
  // is unchanged. Resolution, fps, pixel format and the final finishing encode (finish.js) are not affected.
  // The intermediate encode IS the final video stream (mux/finish copy it), so
  // CRF 20 keeps quality while `veryfast` and a short lookahead keep the encode
  // within the 2-core Celeron's thermal/time budget. Measured on the long-form
  // acceptance run: this is several times faster than the previous default
  // `medium` preset and remains visually transparent for 720p b-roll.
  X264_INTERMEDIATE_ARGS: Object.freeze(['-preset', 'veryfast', '-crf', '20', '-x264-params', 'rc-lookahead=10']),
  AUDIO_ENCODER: 'aac',
  // AAC at the encoder's default (~128 kb/s) overshot true peak by +0.9 dBFS on
  // the 532 s espeak narration (measured with ebur128). 192 kb/s plus the
  // limiter in render.js keeps the encoded true peak below the -0.1 dBFS
  // blocking threshold while preserving intelligibility.
  AUDIO_BITRATE: '192k',
  // Expected FFprobe-reported codec_name values for the encoders above —
  // used at validation time (§10). These are NOT the same strings as the
  // encoder names (e.g. 'libx264' encodes to a stream FFprobe reports as
  // 'h264').
  VIDEO_CODEC_NAME: 'h264',
  AUDIO_CODEC_NAME: 'aac'
});

// Narration engine for v1. espeak-ng is a local, free, open-source,
// offline formant/rule-based synthesizer — no API key, no network call.
// IMPORTANT: unlike neural TTS, espeak-ng is genuinely bit-for-bit
// deterministic (verified: identical input text produces an
// identical output WAV, byte-for-byte, across repeated runs on this
// machine). This is stated as a verified property of this specific
// engine, not assumed of TTS in general — a future neural engine would
// NOT get this same claim without separately verifying it.
export const NARRATION_ENGINE = 'espeak-ng';

// Narration provider modes / recorded provider names. Kokoro (neural,
// hexgrad/kokoro-js) is the preferred worker; espeak-ng stays the fallback.
// NOTE: the bit-for-bit determinism claim above applies to espeak-ng ONLY.
export const NARRATION_PROVIDER = Object.freeze({ ESPEAK: 'espeak-ng', KOKORO: 'kokoro', AUTO: 'auto' });

// Optional local ASR worker (whisper.cpp, MIT). Disabled unless ASR_PROVIDER
// is set to 'whisper.cpp'. TIMING_SOURCE names where a timing came from so
// ASR-measured timing is never confused with text-estimated timing.
export const ASR_PROVIDER = Object.freeze({ NONE: 'none', WHISPER_CPP: 'whisper.cpp' });
export const TIMING_SOURCE = Object.freeze({ TEXT_ESTIMATED: 'text-estimated', ASR: 'asr' });

// Caption/subtitle defaults for deterministic burned-in captions (Media
// Production v1.1). A small, fixed styling configuration — not a theme
// system — consumed by FFmpeg's `subtitles` filter via its `force_style`
// option (libass ASS style syntax).
export const CAPTION_DEFAULTS = Object.freeze({
  MAX_CAPTION_LENGTH: 80,
  FONT_NAME: 'DejaVu Sans',
  FONT_SIZE: 18,
  ALIGNMENT: 2,
  MARGIN_V: 30,
  PRIMARY_COLOUR: '&H00FFFFFF',
  OUTLINE_COLOUR: '&H00000000',
  BORDER_STYLE: 1,
  OUTLINE: 2
});

// Media Production v1.2 — deterministic visual sequencing. A visual is
// never shown for less than this many seconds: below this, a cut reads
// as an unusable flash rather than an intentional scene change. Purely
// a local heuristic threshold, not derived from any external source.
export const SEQUENCING_DEFAULTS = Object.freeze({
  MIN_VISUAL_DURATION_SECONDS: 1.5
});

// Short-form derivative production (v1): a bounded-duration, vertical
// derivative rendered FROM an already-rendered long-form media_artifacts
// row (see pipeline.js#runShortFormProduction and shortFormSelection.js).
// 1080x1920 is the conventional TikTok/Reels/Shorts portrait frame.
// MAX_DURATION_SECONDS is deliberately conservative for this first
// implementation -- comfortably inside every major short-form platform's
// duration ceiling, not tuned to any one platform's exact maximum.
// Reuses RENDER_DEFAULTS' fps/encoder/codec settings unchanged (only
// width/height/duration cap differ for this derivative).
export const SHORT_FORM_RENDER_DEFAULTS = Object.freeze({
  WIDTH: 1080,
  HEIGHT: 1920,
  MAX_DURATION_SECONDS: 60
});
// Short-form caption layout, in OUTPUT PIXELS. libass scales a force_style
// FontSize/MarginV by (frame height / 288), so the long-form values in
// CAPTION_DEFAULTS (tuned for 720p) render ~2.7x too large on the 1920-high
// portrait frame (~120px text, 4-5 lines covering the picture). These are
// converted to libass units in render.js#buildCaptionForceStyle. MARGIN_V_PX
// keeps captions above the bottom ~22% that Shorts/Reels/TikTok overlay with
// their own UI.
export const SHORT_FORM_CAPTION_DEFAULTS = Object.freeze({
  FONT_SIZE_PX: 66,
  MARGIN_V_PX: 420,
  MARGIN_H_PX: 90
});
