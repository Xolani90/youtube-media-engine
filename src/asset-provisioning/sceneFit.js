/**
 * Scene-fit decision rule: "does this image belong to THIS scene's description better than to any other scene's?"
 *
 * Why this exists. An absolute cosine floor (SCENE_RELEVANCE_MIN_SCORE) compares an image against ONE text, so
 * the number depends on how the text is worded and cannot be trusted across scenes or topics. SigLIP is trained
 * to compare ONE image against SEVERAL texts, so this rule scores a candidate against every scene description
 * in the same video and accepts it only when its own scene's description scores strictly highest. It has no
 * tuned numeric constant: nothing here is fitted to any video.
 *
 * Pure and deterministic: no model, no I/O. The score matrix comes from src/media/sceneRelevanceBatch.js.
 *
 * Limits, stated plainly:
 *  - It is meaningful only with at least 3 distinct scene descriptions; with fewer the caller must not use it.
 *  - Two scenes with near-identical descriptions will reject each other's images (a safe failure: the caller
 *    retrieves alternatives instead of accepting).
 *  - It is a relevance SIGNAL, not a rights, factual or safety check.
 *  - Whether it separates relevant from irrelevant images is an empirical question: scripts/eval-scene-fit.js
 *    measures it on the frozen, independently labelled evaluation set. Do not wire it into the pipeline on belief.
 */
export const MIN_DESCRIPTIONS = 3;

/**
 * @param {number[]} row  scores of ONE image against every scene description, in description order
 * @param {number} ownIndex index of the description this image is being offered for
 * @returns {{accept: boolean, reason: string, margin: number|null, rank: number|null}}
 *   margin = own score minus the best OTHER score (positive means the own description wins).
 */
export function contrastDecision(row, ownIndex) {
  if (!Array.isArray(row) || row.length < MIN_DESCRIPTIONS) return { accept: false, reason: 'too_few_descriptions', margin: null, rank: null };
  if (!Number.isInteger(ownIndex) || ownIndex < 0 || ownIndex >= row.length) return { accept: false, reason: 'bad_own_index', margin: null, rank: null };
  if (row.some((v) => !Number.isFinite(v))) return { accept: false, reason: 'unscored', margin: null, rank: null };
  const own = row[ownIndex];
  let bestOther = -Infinity;
  let rank = 1;
  row.forEach((v, i) => { if (i === ownIndex) return; if (v > bestOther) bestOther = v; if (v >= own) rank += 1; });
  const margin = own - bestOther;
  // Strict: an exact tie is no evidence that the scene fits, so it is a rejection.
  return margin > 0 ? { accept: true, reason: 'own_description_wins', margin, rank: 1 } : { accept: false, reason: 'another_description_fits_better', margin, rank };
}

/**
 * Builds one evaluation case per (item, candidate) pair from a frozen evaluation set.
 * items: [{ itemId, kind, split, description, candidates: [{candidateId}] }]
 * judgments: { items: { [itemId]: { relevant: string[], noneSuitable: boolean } } }
 * descriptions: unique description strings, in the same order as the rows of scoreFor's matrix
 * scoreFor(candidateId) -> number[] (one score per description) or null when the image could not be scored
 * Items that are not positives yet carry relevant candidates are reported as contaminated and skipped, exactly
 * like the preregistered detection analysis does.
 */
export function buildFitCases({ items, judgments, descriptions, scoreFor }) {
  const cases = []; const contaminated = []; const unscored = [];
  for (const it of items) {
    const j = judgments.items[it.itemId];
    if (it.kind !== 'positive' && j.relevant.length > 0) { contaminated.push(it.itemId); continue; }
    const own = descriptions.indexOf(it.description);
    if (own < 0) throw new Error(`description of ${it.itemId} is not in the description list`);
    for (const c of it.candidates) {
      const row = scoreFor(c.candidateId);
      if (!row) {
        unscored.push(`${it.itemId}/${c.candidateId}`);
        cases.push({ itemId: it.itemId, kind: it.kind, split: it.split, candidateId: c.candidateId, relevant: j.relevant.includes(c.candidateId), accepted: false, margin: null, reason: 'unscored' });
        continue;
      }
      const d = contrastDecision(row, own);
      cases.push({ itemId: it.itemId, kind: it.kind, split: it.split, candidateId: c.candidateId, relevant: j.relevant.includes(c.candidateId), accepted: d.accept, margin: d.margin, reason: d.reason });
    }
  }
  return { cases, contaminated, unscored };
}

const rate = (n, d) => (d === 0 ? null : Math.round((n / d) * 1000) / 1000);

/** Confusion counts. falseAcceptance = irrelevant images the rule would accept; falseRejection = relevant images it would refuse. */
export function summarizeCases(cases) {
  const rel = cases.filter((c) => c.relevant); const irr = cases.filter((c) => !c.relevant);
  const falseRejection = rel.filter((c) => !c.accepted).length;
  const falseAcceptance = irr.filter((c) => c.accepted).length;
  return {
    relevant: rel.length, irrelevant: irr.length,
    falseRejection: { count: falseRejection, of: rel.length, rate: rate(falseRejection, rel.length) },
    falseAcceptance: { count: falseAcceptance, of: irr.length, rate: rate(falseAcceptance, irr.length) }
  };
}

/**
 * Per-item pick quality for items that have at least one relevant candidate: the accepted candidate with the
 * largest margin is the pick; it is correct when it is judged relevant. Items with no accepted candidate count as
 * unfilled (the caller would retrieve alternatives), never as a correct pick.
 */
export function summarizePicks(cases) {
  const byItem = new Map();
  for (const c of cases) byItem.set(c.itemId, [...(byItem.get(c.itemId) || []), c]);
  let eligible = 0; let filled = 0; let correct = 0;
  for (const list of byItem.values()) {
    if (!list.some((c) => c.relevant)) continue;
    eligible++;
    const accepted = list.filter((c) => c.accepted).sort((a, b) => (b.margin - a.margin) || (a.candidateId < b.candidateId ? -1 : 1));
    if (accepted.length === 0) continue;
    filled++;
    if (accepted[0].relevant) correct++;
  }
  return { eligibleItems: eligible, filled: { count: filled, of: eligible, rate: rate(filled, eligible) }, correctPick: { count: correct, of: filled, rate: rate(correct, filled) } };
}
