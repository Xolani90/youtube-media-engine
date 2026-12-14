import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (rel) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

const NOTICES = read('THIRD_PARTY_NOTICES.md');
const VIDLINT_LICENSE = read('third_party/vidlint/LICENSE');
const VIDLINT_PROVENANCE = read('third_party/vidlint/PROVENANCE.md');
const SMARTCROP_SRC = read('src/media/vendor/smartcrop.cjs');
const SALIENCY_CROP = read('src/media/saliencyCrop.js');

// Every external tool or donor the engine's code integrates must have an entry in THIRD_PARTY_NOTICES.md.
// Add a row here when a new donor is integrated; the test then fails until the notice is written.
const REQUIRED = [
  ['kokoro-js', /^## Kokoro/m],
  ['espeak-ng', /^## espeak-ng/m],
  ['ffmpeg', /^## FFmpeg and ffprobe/m],
  ['whisper.cpp', /^## whisper\.cpp/m],
  ['@napi-rs/canvas', /^## Thumbnail canvas worker/m],
  ['siglip', /^## Scene-relevance ranker worker \(SigLIP/m],
  ['JEMA diagnostics', /^## JEMA-derived media QA diagnostics/m],
  ['vidlint', /^## vidlint/m],
  ['smartcrop', /^## Smartcrop/m],
  ['YouTube Bulk Uploader ledger', /^## YouTube Bulk Uploader upload-ledger concepts/m],
  ['ipaddr.js donor cross-check', /^## ipaddr\.js special-range cross-check/m],
  ['Google News URL decoder', /^## Google News URL decoder/m]
];

for (const [name, heading] of REQUIRED) {
  test(`THIRD_PARTY_NOTICES.md has a section for ${name}`, () => {
    assert.match(NOTICES, heading);
  });
}

/** The text of one `## ` section, up to the next `## ` heading. */
function section(prefix) {
  const found = NOTICES.split(/^## /m).find((s) => s.startsWith(prefix));
  assert.ok(found, `missing THIRD_PARTY_NOTICES.md section: ${prefix}`);
  return found;
}

test('FFmpeg notice states that the licence is the installed build\'s and records the GPL configuration', () => {
  const sec = section('FFmpeg and ffprobe');
  assert.match(sec, /not bundled/i);
  assert.match(sec, /--enable-gpl/);
  assert.match(sec, /build/i);
});

test('whisper.cpp notice says it is optional and off by default', () => {
  const sec = section('whisper.cpp');
  assert.match(sec, /off by default/i);
  assert.match(sec, /ASR_PROVIDER=whisper\.cpp/);
});

// ---- Donor notices: identity, pinning, licence and adaptation -------------

test('vidlint notice pins the upstream repository, version, commit, licence and holder', () => {
  const sec = section('vidlint');
  assert.match(sec, /https:\/\/github\.com\/ai2922\/vidlint/);
  assert.match(sec, /0\.1\.0/);
  assert.match(sec, /219871459abb624984041186b6772f302038955b/);
  assert.match(sec, /\bMIT\b/);
  assert.match(sec, /Copyright \(c\) 2026 ai2922/);
  assert.match(sec, /Adapted by `src\/media\/videoQc\.js`/);
  assert.match(sec, /third_party\/vidlint\/LICENSE/);
});

test('vidlint licence file retains the MIT text and holder', () => {
  assert.match(VIDLINT_LICENSE, /MIT License/);
  assert.match(VIDLINT_LICENSE, /Copyright \(c\) 2026 ai2922/);
  assert.match(VIDLINT_LICENSE, /Permission is hereby granted, free of charge/);
  assert.match(VIDLINT_LICENSE, /THE SOFTWARE IS PROVIDED "AS IS"/);
});

test('vidlint provenance records the upstream pin and the local fail-closed deviation', () => {
  assert.match(VIDLINT_PROVENANCE, /https:\/\/github\.com\/ai2922\/vidlint/);
  assert.match(VIDLINT_PROVENANCE, /219871459abb624984041186b6772f302038955b/);
  assert.match(VIDLINT_PROVENANCE, /\bMIT\b/);
  assert.match(VIDLINT_PROVENANCE, /AUD-008/);
  assert.match(VIDLINT_PROVENANCE, /fail[- ]closed/i);
  assert.match(VIDLINT_PROVENANCE, /src\/ffmpeg\.mjs/);
  assert.match(VIDLINT_PROVENANCE, /src\/checks\/audio\.mjs/);
  assert.match(VIDLINT_PROVENANCE, /src\/lint\.mjs/);
});

test('smartcrop notice pins the donor repository, version, commit, licence, holder and adaptation', () => {
  const sec = section('Smartcrop');
  assert.match(sec, /https:\/\/github\.com\/jwagner\/smartcrop\.js/);
  assert.match(sec, /v2\.0\.5/);
  assert.match(sec, /027c207e58b969f741e845d24ad888ba3279bb8e/);
  assert.match(sec, /\bMIT\b/);
  assert.match(sec, /Copyright \(c\) 2016 Jonas Wagner/);
  assert.match(sec, /Copyright \(C\) 2018 Jonas Wagner/);
  assert.match(sec, /src\/media\/vendor\/smartcrop\.cjs/);
  assert.match(sec, /src\/media\/saliencyCrop\.js/);
  assert.match(sec, /src\/media\/saliencyCropWorker\.js/);
});

test('smartcrop vendored source retains the MIT text and holder', () => {
  assert.match(SMARTCROP_SRC, /Copyright \(C\) 2018 Jonas Wagner/);
  assert.match(SMARTCROP_SRC, /Permission is hereby granted, free of charge/);
  assert.match(SMARTCROP_SRC, /THE SOFTWARE IS PROVIDED "AS IS"/);
  assert.match(SMARTCROP_SRC, /027c207e58b969f741e845d24ad888ba3279bb8e/);
});

test('smartcrop adaptation points at the real .cjs file, not a stale .js path (AUD-012)', () => {
  assert.match(SALIENCY_CROP, /Vendored source: \.\/vendor\/smartcrop\.cjs/);
  assert.doesNotMatch(SALIENCY_CROP, /Vendored source: \.\/vendor\/smartcrop\.js\b/);
});

test('JEMA notice records the repository, licence, holder and the actual ported functions', () => {
  const sec = section('JEMA-derived media QA diagnostics');
  assert.match(sec, /https:\/\/github\.com\/JEMA-Software-Ltd\/faceless-video-pipeline/);
  assert.match(sec, /\bMIT\b/);
  assert.match(sec, /Copyright \(c\) 2026 JEMA Software Ltd/);
  assert.match(sec, /check_single_colour/);
  assert.match(sec, /check_filesize/);
  assert.match(sec, /src\/media\/qaWorker\.js/);
  assert.match(sec, /ported \(not copied verbatim\)/i);
});

test('YouTube Bulk Uploader notice records repository, pinned commit, licence, holder, adaptation and full MIT text', () => {
  const sec = section('YouTube Bulk Uploader upload-ledger concepts');
  assert.match(sec, /https:\/\/github\.com\/gsanders300\/Youtube-Bulk-Uploader/);
  assert.match(sec, /ef4757d95ed95de5d94ec763da0d4030f776206e/);
  assert.match(sec, /\bMIT\b/);
  assert.match(sec, /Copyright \(c\) 2026 Geoff Sanders/);
  assert.match(sec, /src\/publication\/uploadLedger\.js/);
  assert.match(sec, /src\/publication\/reconciliation\.js/);
  assert.match(sec, /adapted/i);
  assert.ok(sec.includes('Permission is hereby granted, free of charge'));
  assert.ok(sec.includes('THE SOFTWARE IS PROVIDED "AS IS"'));
  assert.ok(sec.includes('WITHOUT WARRANTY OF ANY KIND'));
});

test('ipaddr.js donor notice records repository, version/integrity, licence, holder, non-shipped oracle role and full MIT text', () => {
  const sec = section('ipaddr.js special-range cross-check');
  assert.match(sec, /https:\/\/github\.com\/whitequark\/ipaddr\.js/);
  assert.match(sec, /2\.5\.0/);
  assert.match(sec, /7d4b6c39f9392fb61cf807de6e425e22c10e061f/);
  assert.match(sec, /\bMIT\b/);
  assert.match(sec, /Copyright \(C\) 2011-2017 whitequark/);
  assert.match(sec, /not a runtime dependency/i);
  assert.match(sec, /src\/network\/ssrfGuard\.js/);
  assert.match(sec, /tests\/unit\/ssrf-pinned-transport-local\.test\.js/);
  assert.ok(sec.includes('Permission is hereby granted, free of charge'));
  assert.ok(sec.includes('THE SOFTWARE IS PROVIDED "AS IS"'));
  assert.ok(sec.includes('WITHOUT WARRANTY OF ANY KIND'));
});

test('Kokoro notice pins package versions/licences and marks the model revision unpinned', () => {
  const sec = section('Kokoro TTS narration worker');
  assert.match(sec, /kokoro-js/);
  assert.match(sec, /1\.2\.1/);
  assert.match(sec, /Apache-2\.0/);
  assert.match(sec, /https:\/\/github\.com\/hexgrad\/kokoro/);
  assert.match(sec, /onnx-community\/Kokoro-82M-v1\.0-ONNX/);
  assert.match(sec, /not pinned/i);
  assert.match(sec, /src\/media\/kokoroWorker\.js/);
  assert.match(sec, /src\/media\/narration\.js/);
});

test('SigLIP notice pins the model revision and file hashes and states the undeclared conversion licence', () => {
  const sec = section('Scene-relevance ranker worker');
  assert.match(sec, /https:\/\/github\.com\/huggingface\/transformers\.js/);
  assert.match(sec, /3\.8\.1/);
  assert.match(sec, /Apache-2\.0/);
  assert.match(sec, /Xenova\/siglip-base-patch16-224/);
  assert.match(sec, /4649052661e53c7000355844105f8a1792088239/);
  assert.match(sec, /No license declared/i);
  assert.match(sec, /AD0329B1F35ACC66D8953FF2559CE358DA8EB0A7011794CF951523D63A4DBCE2/);
  assert.match(sec, /EF14A954F3D57E1806666432BD9785004C1DC27100AA260EEE0CB0F10A5DE058/);
  assert.match(sec, /src\/media\/sceneRelevanceWorker\.js/);
  assert.match(sec, /src\/media\/sceneRelevance\.js/);
});

test('thumbnail canvas notice pins the package version, licence, source and bundled font licence', () => {
  const sec = section('Thumbnail canvas worker');
  assert.match(sec, /@napi-rs\/canvas/);
  assert.match(sec, /1\.0\.10/);
  assert.match(sec, /\bMIT\b/);
  assert.match(sec, /https:\/\/github\.com\/Brooooooklyn\/canvas/);
  assert.match(sec, /DejaVu Sans Bold/);
  assert.match(sec, /assets\/fonts\/LICENSE-DejaVu\.txt/);
  assert.match(sec, /src\/media\/thumbnailCanvasWorker\.js/);
  assert.match(sec, /src\/media\/thumbnail\.js/);
});
