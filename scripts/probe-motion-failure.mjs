// scripts/probe-motion-failure.mjs -- read-only probe; writes only to the OS temp dir.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMotionFilter, planMotion, motionFrameCount } from '../src/media/motion.js';

const [image, w = '1080', h = '1920', f = '30', s = '47'] = process.argv.slice(2);
if (!image || !fs.existsSync(image)) { console.error('usage: node scripts/probe-motion-failure.mjs <image> [w] [h] [fps] [seconds]'); process.exit(2); }
const width = Number(w), height = Number(h), fps = Number(f), durationSeconds = Number(s);
const frames = motionFrameCount(durationSeconds, fps);
const motion = planMotion({ assetId: 'probe', segmentIndex: 1 });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-probe-'));

const ver = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
console.log('ffmpeg:', (ver.stdout || ver.error?.message || '').split('\n')[0]);
console.log('node:', process.version, '| free RAM MB:', Math.round(os.freemem() / 1048576), '/ total', Math.round(os.totalmem() / 1048576));
const src = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height,pix_fmt', '-of', 'csv=p=0', image], { encoding: 'utf8' });
console.log('source image:', (src.stdout || src.stderr).trim());

const base = buildMotionFilter({ motion, width, height, fps, durationSeconds });
for (const S of [4, 2, 1]) {
  const vf = base.split(`${width * 4}:${height * 4}`).join(`${width * S}:${height * S}`);
  const out = path.join(dir, `probe-S${S}.mp4`);
  const t = Date.now();
  const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-nostats', '-loglevel', 'warning', '-i', image, '-vf', vf,
    '-frames:v', String(frames), '-r', String(fps), '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', out],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  let got = 'no output';
  if (fs.existsSync(out)) {
    const p = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames,width,height', '-of', 'csv=p=0', out], { encoding: 'utf8' });
    got = (p.stdout || p.stderr).trim() || 'unreadable output';
  }
  console.log(`\n--- prescale ${S}: exit=${r.status} signal=${r.signal} error=${r.error?.code ?? '-'} secs=${((Date.now() - t) / 1000).toFixed(1)} expected_frames=${frames} got=${got}`);
  console.log((r.stderr || '').trim().split('\n').slice(-8).join('\n'));
}
fs.rmSync(dir, { recursive: true, force: true });
