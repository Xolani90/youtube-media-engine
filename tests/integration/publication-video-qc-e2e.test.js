// AUD-007 end-to-end refusal with REAL rendered media and the REAL vidlint
// child-process gate. No QC helper/PASS injection: a valid Gate 2 PASS and a
// matching DB checksum are not enough when the fresh publication QC verdict
// is FAIL. Disposable SQLite database, temp files and mock adapter only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../../src/config/index.js';
import { runFinalCompliance } from '../../src/compliance/pipeline.js';
import { runPublication } from '../../src/publication/pipeline.js';
import { PublicationProvider } from '../../src/publication/PublicationProvider.js';
import { PUBLICATION_RESULT_STATUS } from '../../src/publication/constants.js';
import { runVideoQcGate } from '../../src/media/videoQcGate.js';
import { withGate2Fixture, sha256Hex } from '../helpers/gate2-rule-fixture.js';

const haveFfmpeg = (() => {
  const r = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  return !r.error && r.status === 0;
})();

function makeQcFailingMp4(file) {
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=5',
    '-f', 'lavfi', '-i', 'sine=frequency=330:duration=5',
    '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='between(t,2,4)'",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
}

class RecordingAdapter extends PublicationProvider {
  constructor() {
    super();
    this.calls = [];
  }
  get id() { return 'youtube'; }
  async publish(request) {
    this.calls.push(request);
    return {
      status: PUBLICATION_RESULT_STATUS.SUCCESS,
      provider: 'youtube', providerItemId: 'MUST_NOT_EXIST', providerUrl: 'https://example.test/MUST_NOT_EXIST'
    };
  }
}

async function withLiveAuthorized(contentVersionId, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-qc-e2e-auth-'));
  const file = path.join(dir, 'authorized.json');
  fs.writeFileSync(file, JSON.stringify([`publish:youtube:${contentVersionId}`]));
  const saved = {
    path: config.authorizedExternalActionsPath,
    mode: config.runMode,
    autonomous: config.autonomousEnabled
  };
  Object.assign(config, {
    authorizedExternalActionsPath: file,
    runMode: 'LIVE',
    autonomousEnabled: true
  });
  try {
    return await fn();
  } finally {
    Object.assign(config, {
      authorizedExternalActionsPath: saved.path,
      runMode: saved.mode,
      autonomousEnabled: saved.autonomous
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('AUD-007 E2E: a real Gate 2 PASS and a fresh FAIL QC verdict refuse before D-C2, claim, provider and retry', { skip: !haveFfmpeg }, async () => {
  await withGate2Fixture(async (fx) => {
    // The fixture is fully Gate-2-passable. Replace its media with a real
    // decodable video that vidlint blocks for a black segment, and update the
    // persisted checksum so Gate 2 can still bind the exact target artifact.
    makeQcFailingMp4(fx.mediaPath);
    const bytes = fs.readFileSync(fx.mediaPath);
    const checksum = sha256Hex(bytes);
    fx.storage.run(
      `UPDATE media_artifacts
          SET artifact_checksum = ?, duration_seconds = 5, width = 1280, height = 720
        WHERE id = ?`,
      [checksum, fx.mediaArtifactId]
    );
    const gate = runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId });
    assert.equal(gate.outcome, 'PASS', `${gate.outcome} ${gate.reason ?? ''}`);

    // A legacy PASS report is present but must not authorize anything.
    fs.writeFileSync(path.join(fx.dir, 'video-qc.json'), JSON.stringify({
      artifact_type: 'media_video_qc_report_v1',
      file: { name: path.basename(fx.mediaPath), sha256: checksum },
      result: { schema: 'video_qc_result_v1', verdict: 'PASS', passed: true, profile: 'long_form', file: path.basename(fx.mediaPath), blocking: [], warnings: [] }
    }));

    let gateRuns = 0;
    const runQc = (file, stage, opts) => {
      gateRuns += 1;
      assert.equal(opts.env.VIDEO_QC, 'enforce', 'publication enforcement cannot be disabled');
      return runVideoQcGate(file, stage, opts);
    };
    const adapter = new RecordingAdapter();
    const result = await withLiveAuthorized(fx.contentVersionId, () =>
      runPublication({
        storage: fx.storage,
        contentBriefId: fx.contentBriefId,
        provider: 'youtube',
        adapter,
        videoQcOptions: { runQc }
      })
    );

    assert.equal(gateRuns, 1, 'the fresh QC gate was actually executed');
    assert.equal(result.outcome, 'VIDEO_QC_NOT_AUTHORIZING');
    assert.match(result.reason, /VIDEO_QC_FAILED/);
    assert.equal(result.publication, null);
    assert.equal(adapter.calls.length, 0, 'provider adapter must never be invoked');
    assert.equal(fx.storage.get('SELECT COUNT(*) n FROM publications WHERE content_version_id = ?', [fx.contentVersionId]).n, 0, 'nothing was claimed');
    assert.equal(fx.storage.get('SELECT state FROM content_versions WHERE id = ?', [fx.contentVersionId]).state, 'FINAL_COMPLIANCE');
    assert.equal(fx.storage.get(
      "SELECT id FROM decision_log WHERE subject_id = ? AND decision = 'AUTHORIZATION_GRANTED'",
      [fx.contentVersionId]
    ), undefined, 'D-C2 was never reached');
    assert.ok(fx.storage.get(
      "SELECT id FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_NOT_AUTHORIZING'",
      [fx.contentVersionId]
    ), 'the QC refusal is durably recorded');
    assert.equal(fx.storage.all('SELECT * FROM stage_retry_state WHERE subject_id = ?', [fx.contentVersionId]).length, 0, 'no retry budget was consumed');
  });
});
