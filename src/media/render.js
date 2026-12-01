import { runFfmpeg } from './ffmpegFailure.js';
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
import { buildMusicMixFilter } from './audioMix.js';

/**
 * Renders a silent slideslow video from an ordered visual timeline
 * using FFmpeg's concat demuxer (Owner brief §9 — the standard, explicit,
 * inspectable way to compose timed still images/clips without a
 * filter-graph abstraction). Two explicit, separate FFmpeg invocations
 * (this + muxAudio below) rather than one complex filter_complex command
 * — easier to inspect, easier to fail at a specific, attributable step.
 *
 * The FFmpeg concat demuxer requires the final listed file to be
 * repeated without a trailing `duration` directive (a documented FFmpeg
 * quirk: the last file's `duration` is otherwise not honored) — that
 * repetition is applied here, not left to the caller.
 */
export function renderSilentVideo({ visualTiming, width, height, fps, videoEncoder, listPath, outputPath, subtitlesPath = null, captionStyle = null }) {
  if (!visualTiming || visualTiming.length === 0) {
    throw new Error('renderSilentVideo requires at least one visual timing segment');
  }

  const escape = (p) => p.replace(/'/g, "'\\''");
  const lines = [];
  for (const seg of visualTiming) {
    lines.push(`file '${escape(seg.location)}'`);
    lines.push(`duration ${seg.duration_seconds}`);
  }
  const last = visualTiming[visualTiming.length - 1];
  // The repeat-last-file quirk workaround only applies to still images. A
  // pre-rendered motion clip (motion.js) is a real video file whose `duration`
  // is honored, and repeating it would replay the whole clip.
  if (!last.pre_rendered) lines.push(`file '${escape(last.location)}'`);
  fs.writeFileSync(listPath, lines.join('\n') + '\n', 'utf8');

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

/**
 * Muxes narration audio onto the (already-rendered, video-only) silent
 * video, producing the final container. `-shortest` bounds the output to
 * the shorter of the two streams — since visual timing (§7) is computed
 * to sum exactly to the narration duration, this is a safety bound, not
 * the mechanism that aligns them.
 */
export function muxNarration({ silentVideoPath, narrationPath, audioEncoder, outputPath, normalizeLoudness = true, music = null }) {
  // Optional background music (audioMix.js): `music` is
  // { path, narrationDurationSeconds, params }. Absent -> the code below is
  // exactly the original narration-only command. Present -> ONE filter graph
  // ducks the music under the narration, mixes, and then applies the SAME
  // loudnorm targets to the mix (normalization stays the last audio step).
  if (music) {
    const filter = buildMusicMixFilter({
      params: music.params,
      narrationDurationSeconds: music.narrationDurationSeconds,
      sampleRate: LOUDNORM_OUTPUT_SAMPLE_RATE,
      loudnorm: normalizeLoudness ? LOUDNORM_TARGETS : null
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
        '-shortest',
        '-movflags', '+faststart',
        outputPath
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return;
  }
  // Single-pass EBU R128 loudness normalization (FFmpeg `loudnorm`, the
  // established approach for consistent voice level). loudnorm internally
  // resamples to 192 kHz, so the output rate is pinned explicitly to 48 kHz.
  // Targets: -16 LUFS integrated, -1.5 dBTP true peak, LRA 11 (common
  // online-video spoken-word targets). Pass normalizeLoudness: false to keep
  // the previous pass-through audio.
  const audioFilterArgs = normalizeLoudness
    ? ['-af', `loudnorm=I=${LOUDNORM_TARGETS.I}:TP=${LOUDNORM_TARGETS.TP}:LRA=${LOUDNORM_TARGETS.LRA}`, '-ar', String(LOUDNORM_OUTPUT_SAMPLE_RATE)]
    : [];
  runFfmpeg('mux',
    [
      '-y',
      '-i', silentVideoPath,
      '-i', narrationPath,
      '-c:v', 'copy',
      ...audioFilterArgs,
      '-c:a', audioEncoder,
      '-shortest',
      '-movflags', '+faststart',
      outputPath
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
}