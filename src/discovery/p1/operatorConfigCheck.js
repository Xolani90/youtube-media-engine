import { loadCredibilityConfig } from './credibility.js';
import { loadSourceClassificationConfig } from './sourceClassification.js';
import { loadP1FeedConfig } from './runP1Discovery.js';

/**
 * Read-only operator-configuration readiness check for P1 (B-09).
 *
 * This module loads the three operator config files through the existing
 * validators and reports — without writing to any database and without
 * making any network request — whether they are structurally valid and
 * whether they are sufficient for a genuine COMPLETE discovery run.
 *
 * Fail-closed semantics inherited from the loaders:
 * - Shipped empty configs parse successfully but are NOT live-ready:
 *   credibility stays UNASSESSED (score 1), no GOV/UN type validates, and
 *   there are no feeds to acquire.
 * - A feed declaring GOV_REPORT/UN_AGENCY needs a matching OD-12
 *   exact-host rule; without one it is reported here as not ready.
 * - Structural defects (missing attestor/rubric, duplicate rules, missing
 *   hosts, >20 feeds, invalid source-type vocabulary) make the loader
 *   throw; that is reported as `ok:false`, never silently coerced.
 *
 * This check cannot verify that a named attestor is a real person, that a
 * credibility score is honest, or that a publisher's terms permit the
 * acquisition. Those attestations remain operator/legal inputs (see
 * AME_P1_OPERATOR_CONFIGURATION_GUIDE.md). A PASS here means only:
 * structurally valid AND populated.
 */
export function checkP1OperatorConfig({
  credibilityPath,
  classificationPath,
  feedsPath,
} = {}) {
  const checks = [];
  const add = (id, status, detail) => checks.push({ id, status, detail });

  let credibility = null;
  let classification = null;
  let feeds = null;
  let loadersOk = true;

  try {
    credibility = loadCredibilityConfig(credibilityPath);
    add(
      'credibility_config',
      credibility.configured ? 'PASS' : 'NOT_CONFIGURED',
      credibility.configured
        ? `rubricId=${credibility.rubricId} attestor=${credibility.attestor} rules(host)=${credibility.byHost.size} rules(publisher)=${credibility.byPublisher.size} rules(sourceType)=${credibility.bySourceType.size}`
        : 'no rules: every score resolves to UNASSESSED score 1 (fail-closed; R4 cannot pass its credibility check)',
    );
  } catch (e) {
    loadersOk = false;
    add('credibility_config', 'FAIL', e.message);
  }

  try {
    classification = loadSourceClassificationConfig(classificationPath);
    add(
      'source_classification_config',
      classification.configured ? 'PASS' : 'NOT_CONFIGURED',
      classification.configured
        ? `configId=${classification.configId} attestor=${classification.attestor} hosts attested=${classification.byHost.size}`
        : 'no rules: only the RSS_FEED default validates; no GOV_REPORT/UN_AGENCY type can validate',
    );
  } catch (e) {
    loadersOk = false;
    add('source_classification_config', 'FAIL', e.message);
  }

  try {
    feeds = loadP1FeedConfig(feedsPath);
    add(
      'feed_allowlist',
      feeds.feeds.length > 0 ? 'PASS' : 'NOT_CONFIGURED',
      feeds.feeds.length > 0
        ? `${feeds.feeds.length} feed(s); hosts allowlist present on every feed (loader-enforced)`
        : 'feeds array is empty: a live run would acquire nothing',
    );
  } catch (e) {
    loadersOk = false;
    add('feed_allowlist', 'FAIL', e.message);
  }

  // OD-12 coherence: a GOV/UN declaration without the classification
  // config can never validate. Report it explicitly rather than letting
  // the run silently downgrade to RSS.
  let authoritativeFeedsReady = true;
  if (feeds && classification) {
    const authoritative = feeds.feeds.filter(
      (f) => f.sourceTypeDeclared === 'GOV_REPORT' || f.sourceTypeDeclared === 'UN_AGENCY',
    );
    if (authoritative.length > 0 && !classification.configured) {
      authoritativeFeedsReady = false;
      add(
        'authoritative_declarations',
        'FAIL',
        `${authoritative.length} feed(s) declare GOV_REPORT/UN_AGENCY (${authoritative.map((f) => f.id).join(', ')}) but the OD-12 classification config has no rules; they would downgrade to RSS_FEED/UNVALIDATED`,
      );
    } else if (authoritative.length > 0) {
      add(
        'authoritative_declarations',
        'PASS',
        `${authoritative.length} authoritative feed(s) declared; validation still depends on each host matching an attested OD-12 rule at acquisition time`,
      );
    } else {
      add('authoritative_declarations', 'PASS', 'no GOV_REPORT/UN_AGENCY declarations in the feed allowlist');
    }
  }

  const readyForLiveComplete = Boolean(
    loadersOk
    && credibility?.configured
    && feeds && feeds.feeds.length > 0
    && authoritativeFeedsReady,
  );

  return {
    // Structural validity only: the shipped empty configs are valid JSON
    // through the loaders, so ok=true with ready=false is the expected
    // fail-closed state of a fresh checkout.
    ok: loadersOk,
    readyForLiveComplete,
    credibilityConfigured: Boolean(credibility?.configured),
    classificationConfigured: Boolean(classification?.configured),
    feedCount: feeds ? feeds.feeds.length : null,
    credibilityDigest: credibility?.digest ?? null,
    classificationDigest: classification?.digest ?? null,
    checks,
  };
}
