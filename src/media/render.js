import { runFfmpeg } from './ffmpegFailure.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CAPTION_DEFAULTS, RENDER_DEFAULTS } from './constants.js';

// libass lays out SRT-derived subtitles on a 288-unit-high canvas and scales to the frame.
const LIBASS_SRT_PLAY_RES_Y = 288;

/**
 * Builds the subtitles filter force_style string. With no captionStyle the
 * long-form CAPTION_DEFAULTS are used unchanged. With captionStyle
 * ({fontSizePx, marginVPx, marginHPx}) the pixel values are converted to
 * libass units for the given frame height.
 */
export function buildCaptionForceStyle({ height, captionStyle = null }) {
  const toUnits = (px) => Math.max(1, Math.round((px * LIBASS_SRT_PLAY_RES_Y) / height));
  const parts = [
    `FontName=${CAPTION_DEFAULTS.FONT_NAME}`,
    `FontSize=${captionStyle ? toUnits(captionStyle.fontSizePx) : CAPTION_DEFAULTS.FONT_SIZE}`,
    `PrimaryColour=${CAPTION_DEFAULTS.PRIMARY_COLOUR}`,
    `OutlineColour=${CAPTION_DEFAULTS.OUTLINE_COLOUR}`,
    `BorderStyle=${CAPTION_DEFAULTS.BORDER_STYLE}`,
    `Outline=${CAPTION_DEFAULTS.OUTLINE}`,
    `Alignment=${CAPTION_DEFAULTS.ALIGNMENT}`,
    `MarginV=${captionStyle ? toUnits(captionStyle.marginVPx) : CAPTION_DEFAULTS.MARGIN_V}`
  ];
  if (captionStyle?.marginHPx) {
    const h = toUnits(captionStyle.marginHPx);
    parts.push(`MarginL=${h}`, `MarginR=${h}`);
  }
  return parts.join(',');
}
import { buildMusicMixFilter, buildLoudnormStage } from './audioMix.js';

/**
 * Builds the ffmpeg concat-demuxer list for a visual timeline.
 *
 * FFmpeg's concat demuxer does not honour the final entry's `duration`
 * unless the final file is repeated without a trailing duration (still-image
 * workaround). Real video files already carry their own duration, so a
 * `video_clip` or a pre-rendered motion clip must NOT be repeated.
 *
 * Exported for direct, pure unit testing.
 */
export function buildConcatList(visualTiming) {
  if (!visualTiming || visualTiming.length === 0) {
    throw new Error('buildConcatList requires at least one visual timing segment');
  }
  const escape = (p) => p.replace(/'/g, "'\\''");
  const lines = [];
  for (const seg of visualTiming) {
    lines.push(`file '${escape(seg.location)}'`);
    lines.push(`duration ${seg.duration_seconds}`);
  }
  const last = visualTiming[visualTiming.length - 1];
  const lastIsRealVideo = last.pre_rendered === true || last.asset_type === 'video_clip';
  if (!lastIsRealVideo) lines.push(`file '${escape(last.location)}'`);
  return lines.join('\n') + '\n';
}

/**
 * Renders a silent slideslow video from an ordered visual timeline
 * using FFmpeg's concat demuxer (Owner brief §9 — the standard, explicit,
 * inspectable way to compose timed still images/clips without a
 * filter-graph abstraction). Two explicit, separate FFmpeg invocations
 * (this + muxAudio below) rather than one complex filter_complex command
 * — easier to inspect, easier to fail at a specific, attributable step.
 */
export function renderSilentVideo({ visualTiming, width, height, fps, videoEncoder, listPath, outputPath, subtitlesPath = null, captionStyle = null, durationSeconds = null }) {
  if (!visualTiming || visualTiming.length === 0) {
    throw new Error('renderSilentVideo requires at least one visual timing segment');
  }

  fs.writeFileSync(listPath, buildConcatList(visualTiming), 'utf8');

  // Media Production v1.1: captions are burned in by extending this same
  // -vf chain with FFmpeg's `subtitles` filter (libass). The existing
  // scale/pad/fps/format chain is kept intact, not replaced. A render
  // with no caption-worthy text passes no subtitlesPath and renders
  // exactly as v1 did.
  //
  // Windows-specific fix (superseding an earlier quoting-only attempt):
  // FFmpeg's filtergraph parser splits the subtitles filter's path
  // argument on ANY colon it encounters, even inside single quotes
  // (observed: quoting alone did not stop "C:/Users/..." from being
  // split into filename "C" + a bogus "original_size" argument). Rather
  // than continue fighting that parser's escaping rules, the path is
  // kept colon-free entirely: FFmpeg is invoked with its working
  // directory (`cwd`) set to the subtitle file's own directory, and the
  // subtitles filter is given only the bare filename, which never
  // contains a drive letter or any other colon.
  let vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${fps},format=yuv420p`;
  let ffmpegCwd;
  if (subtitlesPath) {
    ffmpegCwd = path.dirname(subtitlesPath);
    const subtitlesBasename = escapeFilterPath(path.basename(subtitlesPath));
    const forceStyle = buildCaptionForceStyle({ height, captionStyle });
    vf += `,subtitles='${subtitlesBasename}':force_style='${forceStyle}'`;
  }

  // listPath/outputPath are passed on the command line as `-safe 0`
  // concat-demuxer/output arguments (not embedded inside a filtergraph
  // option string), so they are unaffected by the colon-splitting issue
  // above and do not need to be relative to ffmpegCwd. Resolve them to
  // absolute paths explicitly, though, since execFileSync's `cwd` option
  // changes what a relative path on this process would mean.
  const args = [
    '-y',
    '-f', 'concat', '-safe', '0', '-i', path.resolve(listPath),
    '-vf', vf,
    '-c:v', videoEncoder,
    // Bounded lookahead + compensating CRF for libx264 (memory; see RENDER_DEFAULTS.X264_INTERMEDIATE_ARGS).
    ...(videoEncoder === 'libx264' ? RENDER_DEFAULTS.X264_INTERMEDIATE_ARGS : []),
    '-pix_fmt', 'yuv420p',
    // Bounds the output to the slot's declared duration. This is essential for
    // a chunk ending on a video_clip: the concat demuxer ignores the final
    // entry's `duration` and would otherwise play the clip to its own end.
    ...(durationSeconds != null ? ['-t', String(durationSeconds)] : []),
    path.resolve(outputPath)
  ];

  try {
    runFfmpeg('render_silent_video', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(ffmpegCwd ? { cwd: ffmpegCwd } : {})
    });
  } finally {
    fs.rmSync(listPath, { force: true });
  }
}

/**
 * Escapes a filename for safe use inside an FFmpeg filtergraph option
 * value (single-quote and backslash are both special there). Only ever
 * applied to a bare filename now (see renderSilentVideo above) — no
 * colon-handling is needed here because the directory component,
 * where a Windows drive-letter colon would appear, is never part of
 * the string passed to this function.
 */
function escapeFilterPath(p) {
  return p.replace(/\\/g, '/').replace(/'/g, "'\\''");
}

function formatSrtTimestamp(totalSeconds) {
  const totalMs = Math.round(totalSeconds * 1000);
  const hh = Math.floor(totalMs / 3600000);
  const mm = Math.floor((totalMs % 3600000) / 60000);
  const ss = Math.floor((totalMs % 60000) / 1000);
  const mmm = totalMs % 1000;
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(hh)}:${pad(mm)}:${pad(ss)},${pad(mmm, 3)}`;
}

/** Writes a deterministic .srt file from caption timing — pure serialization, no timing decisions made here. */
export function writeSrtFile(captionTiming, srtPath) {
  const blocks = captionTiming.map((c, i) => {
    const start = formatSrtTimestamp(c.start_seconds);
    const end = formatSrtTimestamp(c.start_seconds + c.duration_seconds);
    return `${i + 1}\n${start} --> ${end}\n${c.text}\n`;
  });
  fs.writeFileSync(srtPath, blocks.join('\n'), 'utf8');
  return srtPath;
}

export const LOUDNORM_TARGETS = Object.freeze({ I: -16, TP: -1.5, LRA: 11 });
export const LOUDNORM_OUTPUT_SAMPLE_RATE = 48000;
// -3 dBFS sample-peak ceiling. AAC can overshoot a sample-peak limiter by
// roughly 1 dB on transients, so this still leaves true peak below the QC
// -0.1 dBFS blocking threshold with margin.
export const AUDIO_LIMITER_CEILING = 0.708;

/** Parses the JSON block loudnorm prints to stderr in measuring mode. Throws on malformed output. */
export function parseLoudnormJson(stderr) {
  const text = String(stderr ?? '');
  const start = text.lastIndexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('loudnorm_measure_no_json');
  const j = JSON.parse(text.slice(start, end + 1));
  for (const k of ['input_i', 'input_tp', 'input_lra', 'input_thresh', 'target_offset']) {
    if (!Number.isFinite(Number(j[k]))) throw new Error(`loudnorm_measure_${k}_not_finite`);
  }
  return j;
}

/** Pure: narration-only audio chain. Two-pass linear loudnorm when measured, otherwise single-pass; always limiter + 48 kHz. */
export function buildNarrationAudioFilter({ measured = null, targets = LOUDNORM_TARGETS, sampleRate = LOUDNORM_OUTPUT_SAMPLE_RATE, limiter = AUDIO_LIMITER_CEILING } = {}) {
  const stage = buildLoudnormStage({ loudnorm: targets, measured });
  return `${stage},aresample=${sampleRate},alimiter=limit=${limiter}:level=disabled`;
}

function measureLoudness({ inputPath, filter, filterComplex = false, narrationPath = null, musicPath = null, durationSeconds = null }) {
  const args = ['-hide_banner', '-nostdin', '-i', inputPath];
  if (narrationPath) args.push('-i', narrationPath);
  if (musicPath) args.push('-stream_loop', '-1', '-i', musicPath);
  args.push('-vn');
  if (filterComplex) args.push('-filter_complex', filter, '-map', '[aout]');
  else args.push('-af', filter);
  if (durationSeconds != null) args.push('-t', String(durationSeconds));
  args.push('-f', 'null', '-');
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`loudnorm_measure_spawn_failed: ${r.error.message}`);
  if (r.status !== 0) {
    const tail = String(r.stderr ?? '').trim().split('\n').slice(-3).join(' | ');
    throw new Error(`loudnorm_measure_failed: exit=${r.status} ${tail}`.slice(0, 500));
  }
  return parseLoudnormJson(r.stderr);
}

/**
 * Muxes narration audio onto the (already-rendered, video-only) silent
 * video, producing the final container. `-shortest` bounds the output to
 * the shorter of the two streams — since visual timing (§7) is computed
 * to sum exactly to the narration duration, this is a safety bound, not
 * the mechanism that aligns them.
 *
 * Audio is measured first, then encoded through loudnorm's linear second
 * pass followed by alimiter. The previous single-pass dynamic loudnorm at
 * AAC's default bitrate overshot true peak by +0.9 dBFS on a 532 s espeak
 * narration (measured on the encoded file); 192 kb/s plus the limiter keeps
 * the encoded true peak around -2.7 dBFS. If measurement is unavailable the
 * single-pass chain is still limiter-protected (fail-safe, never raw audio).
 */
export function muxNarration({ silentVideoPath, narrationPath, audioEncoder, outputPath, normalizeLoudness = true, music = null }) {
  const audioBitrateArgs = audioEncoder === 'aac' ? ['-b:a', RENDER_DEFAULTS.AUDIO_BITRATE] : [];

  // Optional background music (audioMix.js): `music` is
  // { path, narrationDurationSeconds, params }. Absent -> narration-only.
  // Present -> ONE filter graph ducks the music under the narration, mixes,
  // then applies the same loudness targets to the mix. The mix is measured
  // first so the second pass can be linear and limiter-protected.
  if (music) {
    let measured = null;
    if (normalizeLoudness) {
      try {
        const measureFilter = buildMusicMixFilter({
          params: music.params,
          narrationDurationSeconds: music.narrationDurationSeconds,
          sampleRate: LOUDNORM_OUTPUT_SAMPLE_RATE,
          loudnorm: LOUDNORM_TARGETS,
          printFormat: true
        });
        measured = measureLoudness({
          inputPath: silentVideoPath,
          narrationPath,
          musicPath: music.path,
          filter: measureFilter,
          filterComplex: true,
          durationSeconds: music.narrationDurationSeconds
        });
      } catch { measured = null; }
    }
    const filter = buildMusicMixFilter({
      params: music.params,
      narrationDurationSeconds: music.narrationDurationSeconds,
      sampleRate: LOUDNORM_OUTPUT_SAMPLE_RATE,
      loudnorm: normalizeLoudness ? LOUDNORM_TARGETS : null,
      measured,
      limiter: normalizeLoudness ? AUDIO_LIMITER_CEILING : null
    });
    runFfmpeg('mux_music',
      [
        '-y',
        '-i', silentVideoPath,
        '-i', narrationPath,
        '-stream_loop', '-1', '-i', music.path,
        '-filter_complex', filter,
        '-map', '0:v:0', '-map', '[aout]',
        '-c:v', 'copy',
        '-ar', String(LOUDNORM_OUTPUT_SAMPLE_RATE),
        '-c:a', audioEncoder,
        ...audioBitrateArgs,
        '-shortest',
        '-movflags', '+faststart',
        outputPath
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return;
  }

  let measured = null;
  if (normalizeLoudness) {
    try {
      measured = measureLoudness({
        inputPath: narrationPath,
        filter: `${buildLoudnormStage({ loudnorm: LOUDNORM_TARGETS, printFormat: true })}`
      });
    } catch { measured = null; }
  }
  const audioFilterArgs = normalizeLoudness
    ? ['-af', buildNarrationAudioFilter({ measured }), '-ar', String(LOUDNORM_OUTPUT_SAMPLE_RATE)]
    : [];
  runFfmpeg('mux',
    [
      '-y',
      '-i', silentVideoPath,
      '-i', narrationPath,
      '-c:v', 'copy',
      ...audioFilterArgs,
      '-c:a', audioEncoder,
      ...audioBitrateArgs,
      '-shortest',
      '-movflags', '+faststart',
      outputPath
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
}