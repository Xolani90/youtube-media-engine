import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import { PixabayAssetSourceProvider, boundPixabayQuery, PIXABAY_MAX_QUERY_LENGTH, isAllowedPixabayDownloadUrl, PIXABAY_MAX_DOWNLOAD_BYTES } from '../../src/providers/asset/PixabayAssetSourceProvider.js';
import { markTestTransport, createPinnedTransport } from '../../src/network/ssrfGuard.js';

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

function binaryResponse(status, bytes) {
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  };
}

function freshDownloadDir() {
  return path.join(os.tmpdir(), `pixabay-provider-test-${Date.now()}-${Math.random()}`);
}

function cleanupDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

const SAMPLE_IMAGE_HIT = {
  id: 195893,
  pageURL: 'https://pixabay.com/en/blossom-bloom-flower-195893/',
  type: 'photo',
  tags: 'blossom, bloom, flower',
  webformatURL: 'https://pixabay.com/get/35bbf209e13e39d2_640.jpg',
  largeImageURL: 'https://pixabay.com/get/ed6a99fd0a76647_1280.jpg',
  user: 'Josch13'
};

const SAMPLE_VIDEO_HIT = {
  id: 125,
  pageURL: 'https://pixabay.com/videos/id-125/',
  type: 'film',
  tags: 'flowers, yellow, blossom',
  videos: {
    large: { url: 'https://cdn.pixabay.com/video/large.mp4', width: 1920, height: 1080, size: 100 },
    medium: { url: 'https://cdn.pixabay.com/video/medium.mp4', width: 1280, height: 720, size: 50 },
    small: { url: 'https://cdn.pixabay.com/video/small.mp4', width: 640, height: 360, size: 20 },
    tiny: { url: 'https://cdn.pixabay.com/video/tiny.mp4', width: 480, height: 270, size: 10 }
  },
  user: 'Coverr-Free-Footage'
};

test('id is "pixabay"', () => {
  const provider = new PixabayAssetSourceProvider({ apiKeyProvider: () => 'key123' });
  assert.equal(provider.id, 'pixabay');
});

test('healthCheck: true when an API key is configured, false when missing -- never calls the network', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => { fetchCalls++; throw new Error('should not be called'); };

  const withKey = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123' });
  assert.equal(await withKey.healthCheck(), true);

  const withoutKey = new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => undefined });
  assert.equal(await withoutKey.healthCheck(), false);

  assert.equal(fetchCalls, 0, 'healthCheck must never perform a network call');
});

test('acquireVisualAsset: missing query throws (request validation)', async () => {
  const provider = new PixabayAssetSourceProvider({ apiKeyProvider: () => 'key123' });
  await assert.rejects(
    () => provider.acquireVisualAsset({ assetTypes: ['image'] }),
    /non-empty query/
  );
});

test('acquireVisualAsset: missing API key returns a MISSING_API_KEY failure, never throws, never calls the network', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => { fetchCalls++; throw new Error('should not be called'); };
  const provider = new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => undefined });

  const result = await provider.acquireVisualAsset({ query: 'a lighthouse', assetTypes: ['image'] });
  assert.equal(result.failure.kind, 'MISSING_API_KEY');
  assert.equal(fetchCalls, 0);
});

test('acquireVisualAsset: unsupported asset type returns an UNSUPPORTED_ASSET_TYPE failure without calling the network', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => { fetchCalls++; throw new Error('should not be called'); };
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123' });

  const result = await provider.acquireVisualAsset({ query: 'a lighthouse', assetTypes: ['audio_clip'] });
  assert.equal(result.failure.kind, 'UNSUPPORTED_ASSET_TYPE');
  assert.equal(fetchCalls, 0);
});

test('acquireVisualAsset: valid image search request is well-formed', async () => {
  let capturedUrl;
  const downloadDir = freshDownloadDir();
  const fetchImpl = async (url) => {
    if (!capturedUrl) {
      capturedUrl = url;
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    return binaryResponse(200, Buffer.from('fake-jpeg-bytes'));
  };
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123', downloadDir });

  try {
    await provider.acquireVisualAsset({ query: 'yellow flowers', assetTypes: ['image'] });
    const parsed = new URL(capturedUrl);
    assert.equal(parsed.origin + parsed.pathname, 'https://pixabay.com/api/');
    assert.equal(parsed.searchParams.get('key'), 'key123');
    assert.equal(parsed.searchParams.get('q'), 'yellow flowers');
    assert.equal(parsed.searchParams.get('image_type'), 'photo');
  } finally {
    cleanupDir(downloadDir);
  }
});

test('acquireVisualAsset: valid video search request is well-formed and hits the videos endpoint', async () => {
  let capturedUrl;
  const downloadDir = freshDownloadDir();
  const fetchImpl = async (url) => {
    if (!capturedUrl) {
      capturedUrl = url;
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_VIDEO_HIT] });
    }
    return binaryResponse(200, Buffer.from('fake-mp4-bytes'));
  };
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123', downloadDir });

  try {
    await provider.acquireVisualAsset({ query: 'yellow flowers', assetTypes: ['video_clip'] });
    const parsed = new URL(capturedUrl);
    assert.equal(parsed.origin + parsed.pathname, 'https://pixabay.com/api/videos/');
    assert.equal(parsed.searchParams.get('key'), 'key123');
  } finally {
    cleanupDir(downloadDir);
  }
});

test('acquireVisualAsset: image candidate selection prefers largeImageURL and downloads/checksums it', async () => {
  const downloadDir = freshDownloadDir();
  const fileBytes = Buffer.from('fake-jpeg-bytes-for-checksum-test');
  let downloadedUrl;
  const fetchImpl = async (url) => {
    if (url.startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    downloadedUrl = url;
    return binaryResponse(200, fileBytes);
  };
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123', downloadDir });

  try {
    const result = await provider.acquireVisualAsset({ query: 'yellow flowers', assetTypes: ['image'] });

    assert.equal(downloadedUrl, SAMPLE_IMAGE_HIT.largeImageURL);
    assert.equal(result.assetType, 'image');
    assert.ok(fs.existsSync(result.location));
    assert.equal(fs.readFileSync(result.location).toString(), fileBytes.toString());

    const expectedChecksum = crypto.createHash('sha256').update(fileBytes).digest('hex');
    assert.equal(result.checksum, expectedChecksum);
    assert.equal(result.origin, SAMPLE_IMAGE_HIT.pageURL);
    assert.equal(result.verificationStatus, 'UNVERIFIED');
    assert.equal(result.attributionRequired, false);
    assert.match(result.license, /Pixabay/);
  } finally {
    cleanupDir(downloadDir);
  }
});

test('acquireVisualAsset: video candidate selection prefers the medium rendition', async () => {
  const downloadDir = freshDownloadDir();
  let downloadedUrl;
  const fetchImpl = async (url) => {
    if (url.includes('/api/videos/')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_VIDEO_HIT] });
    }
    downloadedUrl = url;
    return binaryResponse(200, Buffer.from('fake-mp4-bytes'));
  };
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123', downloadDir });

  try {
    const result = await provider.acquireVisualAsset({ query: 'yellow flowers', assetTypes: ['video_clip'] });
    assert.equal(downloadedUrl, SAMPLE_VIDEO_HIT.videos.medium.url);
    assert.equal(result.assetType, 'video_clip');
  } finally {
    cleanupDir(downloadDir);
  }
});

test('acquireVisualAsset: no results returns an EMPTY_RESULT failure', async () => {
  const fetchImpl = async () => jsonResponse(200, { total: 0, totalHits: 0, hits: [] });
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123' });

  const result = await provider.acquireVisualAsset({ query: 'a very obscure thing', assetTypes: ['image'] });
  assert.equal(result.failure.kind, 'EMPTY_RESULT');
  assert.equal(result.failure.hitCount, 0);
});

test('acquireVisualAsset: malformed API response (no hits array) returns a MALFORMED_RESPONSE failure', async () => {
  const fetchImpl = async () => jsonResponse(200, { total: 0 });
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123' });

  const result = await provider.acquireVisualAsset({ query: 'anything', assetTypes: ['image'] });
  assert.equal(result.failure.kind, 'MALFORMED_RESPONSE');
});

test('acquireVisualAsset: a non-OK search HTTP response (e.g. 429 rate limit) returns a RATE_LIMIT failure, never throws', async () => {
  const fetchImpl = async () => jsonResponse(429, 'API rate limit exceeded');
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123' });

  const result = await provider.acquireVisualAsset({ query: 'anything', assetTypes: ['image'] });
  assert.equal(result.failure.kind, 'RATE_LIMIT');
  assert.equal(result.failure.status, 429);
});

test('acquireVisualAsset: download failure (non-OK download response) cleans up and returns a DOWNLOAD_FAILURE failure', async () => {
  const downloadDir = freshDownloadDir();
  const fetchImpl = async (url) => {
    if (url.startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    return jsonResponse(500, {});
  };
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123', downloadDir });

  try {
    const result = await provider.acquireVisualAsset({ query: 'yellow flowers', assetTypes: ['image'] });
    assert.equal(result.failure.kind, 'DOWNLOAD_FAILURE');
    assert.equal(result.failure.status, 500);
    // No partial files should be left behind.
    if (fs.existsSync(downloadDir)) {
      assert.deepEqual(fs.readdirSync(downloadDir), []);
    }
  } finally {
    cleanupDir(downloadDir);
  }
});

test('acquireVisualAsset: an empty downloaded file is treated as a failure, cleaned up, and never returned', async () => {
  const downloadDir = freshDownloadDir();
  const fetchImpl = async (url) => {
    if (url.startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    return binaryResponse(200, Buffer.alloc(0));
  };
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123', downloadDir });

  try {
    const result = await provider.acquireVisualAsset({ query: 'yellow flowers', assetTypes: ['image'] });
    assert.equal(result.failure.kind, 'DOWNLOAD_FAILURE');
    if (fs.existsSync(downloadDir)) {
      assert.deepEqual(fs.readdirSync(downloadDir), []);
    }
  } finally {
    cleanupDir(downloadDir);
  }
});

test('acquireVisualAsset: verificationStatus is always UNVERIFIED, never fabricated as VERIFIED', async () => {
  const downloadDir = freshDownloadDir();
  const fetchImpl = async (url) => {
    if (url.startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    return binaryResponse(200, Buffer.from('bytes'));
  };
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123', downloadDir });

  try {
    const result = await provider.acquireVisualAsset({ query: 'yellow flowers', assetTypes: ['image'] });
    assert.equal(result.verificationStatus, 'UNVERIFIED');
  } finally {
    cleanupDir(downloadDir);
  }
});

test('acquireVisualAsset: provenance mapping includes pixabay id, source URL, and license notes', async () => {
  const downloadDir = freshDownloadDir();
  const fetchImpl = async (url) => {
    if (url.startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    return binaryResponse(200, Buffer.from('bytes'));
  };
  const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123', downloadDir });

  try {
    const result = await provider.acquireVisualAsset({ query: 'yellow flowers', assetTypes: ['image'] });
    assert.match(result.provenanceNotes, /pixabayId=195893/);
    assert.match(result.provenanceNotes, /sourceUrl=https:\/\/pixabay\.com\/en\/blossom-bloom-flower-195893\//);
    assert.match(result.usageRestrictions, /standalone/);
  } finally {
    cleanupDir(downloadDir);
  }
});

test('boundPixabayQuery: a short query is returned unchanged (whitespace normalized)', () => {
  assert.equal(boundPixabayQuery('  yellow   flowers '), 'yellow flowers');
});

test('boundPixabayQuery: an over-long query is cut at a word boundary within the 100-char limit', () => {
  const long = 'A sweeping cinematic aerial shot of snow-capped mountain peaks at sunrise with drifting clouds and a calm alpine lake below';
  const out = boundPixabayQuery(long);
  assert.ok(long.length > PIXABAY_MAX_QUERY_LENGTH);
  assert.ok(out.length <= PIXABAY_MAX_QUERY_LENGTH);
  assert.ok(long.startsWith(out));
  assert.ok(long[out.length] === ' ', 'must not cut mid-word');
});

test('boundPixabayQuery: exactly 100 characters is kept; a single 150-char token is hard-cut to 100', () => {
  assert.equal(boundPixabayQuery('a'.repeat(100)).length, 100);
  assert.equal(boundPixabayQuery('a'.repeat(150)).length, 100);
});

test('acquireVisualAsset: an over-long query is sent to Pixabay bounded to 100 characters (image and video)', async () => {
  const long = 'word '.repeat(60).trim();
  for (const assetType of ['image', 'video_clip']) {
    let capturedUrl;
    const downloadDir = freshDownloadDir();
    const fetchImpl = async (url) => {
      if (!capturedUrl) {
        capturedUrl = url;
        return jsonResponse(200, { total: 0, totalHits: 0, hits: [] });
      }
      return binaryResponse(200, Buffer.from('x'));
    };
    const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl), apiKeyProvider: () => 'key123', downloadDir });
    try {
      await provider.acquireVisualAsset({ query: long, assetTypes: [assetType] });
      const q = new URL(capturedUrl).searchParams.get('q');
      assert.ok(q.length <= PIXABAY_MAX_QUERY_LENGTH, `${assetType} q length ${q.length}`);
    } finally {
      cleanupDir(downloadDir);
    }
  }
});

test('defense in depth: an over-long legacy visual_ideas still yields a query of at most 100 characters', async () => {
  const { deriveVisualQuery } = await import('../../src/asset-provisioning/visualQuery.js');
  const legacy = 'Infographics showing the two-year construction timeline alongside projected hiring phases, and maps highlighting the planned site';
  const q = boundPixabayQuery(deriveVisualQuery({ visual_ideas: legacy }, { body: '' }));
  assert.ok(legacy.length > 100);
  assert.ok(q.length <= PIXABAY_MAX_QUERY_LENGTH);
});

test('default key provider trims whitespace/newlines from PIXABAY_API_KEY before building the request', async () => {
  const saved = process.env.PIXABAY_API_KEY;
  let requestedUrl = null;
  const fetchImpl = async (url) => {
    requestedUrl = String(url);
    return jsonResponse(200, { total: 0, totalHits: 0, hits: [] });
  };
  try {
    process.env.PIXABAY_API_KEY = '  key123\r\n';
    const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl) });
    await provider.acquireVisualAsset({ query: 'server room', assetTypes: ['image'] });
    assert.ok(requestedUrl, 'a request should have been made');
    assert.equal(new URL(requestedUrl).searchParams.get('key'), 'key123');
    assert.ok(!/%0A|%0D|%20|\+/.test(new URL(requestedUrl).searchParams.get('key') + requestedUrl.split('key=')[1].split('&')[0]));
  } finally {
    if (saved === undefined) delete process.env.PIXABAY_API_KEY;
    else process.env.PIXABAY_API_KEY = saved;
  }
});

// ---------------------------------------------------------------------------
// PIXABAY-DOWNLOAD-001 regression suite. Provider-API URLs are untrusted
// input: only HTTPS on pixabay.com / cdn.pixabay.com may be fetched, via the
// shared pinned transport (resolveSafeFetch), with manual per-hop-validated
// redirects, a bounded timeout, and a streaming 150 MiB ceiling. All fetch
// doubles below are explicitly marked test transports; the one real-socket
// test uses a loopback server that must never be contacted.
const HOSTILE_DOWNLOAD_URLS = [
  ['http (non-TLS)', 'http://cdn.pixabay.com/photo/x.jpg'],
  ['loopback IPv4', 'http://127.0.0.1:8080/x.jpg'],
  ['loopback IPv6', 'https://[::1]/x.jpg'],
  ['RFC1918 10/8', 'https://10.0.0.5/x.jpg'],
  ['RFC1918 192.168/16', 'https://192.168.1.20/x.jpg'],
  ['RFC1918 172.16/12', 'https://172.31.0.9/x.jpg'],
  ['link-local', 'https://169.254.169.254/latest/meta-data/'],
  ['cloud metadata (http)', 'http://169.254.169.254/latest/meta-data/'],
  ['public IP literal', 'https://8.8.8.8/x.jpg'],
  ['unapproved public host', 'https://example.com/x.jpg'],
  ['lookalike suffix-host', 'https://pixabay.com.evil.example/x.jpg'],
  ['lookalike glued host', 'https://evilpixabay.com/x.jpg'],
  ['credential-bearing', 'https://user:pass@cdn.pixabay.com/x.jpg'],
  ['unexpected port', 'https://cdn.pixabay.com:8443/x.jpg'],
  ['localhost name', 'https://localhost/x.jpg'],
  ['malformed', 'not a url'],
  ['empty', ''],
];

test('PIXABAY-DOWNLOAD-001: isAllowedPixabayDownloadUrl accepts only vetted Pixabay HTTPS hosts', () => {
  for (const ok of ['https://cdn.pixabay.com/photo/a.jpg', 'https://pixabay.com/get/abc_1280.jpg']) {
    assert.equal(isAllowedPixabayDownloadUrl(ok), true, ok);
  }
  for (const [label, u] of HOSTILE_DOWNLOAD_URLS) {
    assert.equal(isAllowedPixabayDownloadUrl(u), false, `${label}: ${u}`);
  }
  assert.equal(PIXABAY_MAX_DOWNLOAD_BYTES, 150 * 1024 * 1024);
});

test('PIXABAY-DOWNLOAD-001: hostile candidate URLs are never fetched; legit fallback is used', async () => {
  for (const [label, hostile] of HOSTILE_DOWNLOAD_URLS) {
    const downloadDir = freshDownloadDir();
    const fetched = [];
    const fetchImpl = markTestTransport(async (url) => {
      fetched.push(String(url));
      if (String(url).startsWith('https://pixabay.com/api/?')) {
        return jsonResponse(200, {
          total: 1, totalHits: 1,
          hits: [{ ...SAMPLE_IMAGE_HIT, largeImageURL: hostile, webformatURL: 'https://cdn.pixabay.com/photo/ok.jpg' }],
        });
      }
      return binaryResponse(200, Buffer.from('ok-bytes'));
    });
    const provider = new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => 'key123', downloadDir });
    try {
      const result = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
      assert.equal(result.assetType, 'image', `${label}: legit webformatURL fallback must succeed`);
      assert.ok(!fetched.includes(hostile), `${label}: hostile URL must never be fetched`);
      assert.ok(fetched.includes('https://cdn.pixabay.com/photo/ok.jpg'), label);
    } finally { cleanupDir(downloadDir); }
  }
});

test('PIXABAY-DOWNLOAD-001: when every candidate URL is hostile the hit is unusable and nothing is fetched', async () => {
  const downloadDir = freshDownloadDir();
  const fetched = [];
  const fetchImpl = markTestTransport(async (url) => {
    fetched.push(String(url));
    return jsonResponse(200, {
      total: 1, totalHits: 1,
      hits: [{ ...SAMPLE_IMAGE_HIT, largeImageURL: 'http://169.254.169.254/latest/meta-data/', webformatURL: 'http://127.0.0.1/x.jpg' }],
    });
  });
  const provider = new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => 'key123', downloadDir });
  try {
    const result = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(result.failure.kind, 'EMPTY_RESULT');
    assert.deepEqual(fetched.filter((u) => !u.includes('/api/')), [], 'no download request may be made');
    assert.equal((fs.existsSync(downloadDir) ? fs.readdirSync(downloadDir) : []).length, 0);
  } finally { cleanupDir(downloadDir); }
});

test('PIXABAY-DOWNLOAD-001: direct _downloadAsset re-validates (defence in depth) without fetching', async () => {
  const downloadDir = freshDownloadDir();
  let calls = 0;
  const fetchImpl = markTestTransport(async () => { calls++; return binaryResponse(200, Buffer.from('x')); });
  const provider = new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => 'key123', downloadDir });
  for (const [label, u] of HOSTILE_DOWNLOAD_URLS) {
    const r = await provider._downloadAsset(u, 'image');
    assert.match(r.failure ?? '', /not an allowed Pixabay HTTPS host/, label);
  }
  assert.equal(calls, 0);
  cleanupDir(downloadDir);
});

test('PIXABAY-DOWNLOAD-001: redirects are manual and every hop is re-validated', async () => {
  const redirectTargets = [
    ['loopback', 'http://127.0.0.1:8080/secret'],
    ['private', 'https://10.0.0.5/secret'],
    ['metadata', 'http://169.254.169.254/latest/meta-data/'],
    ['unapproved public', 'https://example.com/x.jpg'],
    ['lookalike', 'https://pixabay.com.evil.example/x.jpg'],
  ];
  for (const [label, location] of redirectTargets) {
    const downloadDir = freshDownloadDir();
    const fetched = [];
    const fetchImpl = markTestTransport(async (url) => {
      fetched.push(String(url));
      if (String(url).startsWith('https://pixabay.com/api/?')) {
        return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
      }
      return { ok: false, status: 302, headers: { get: (h) => (h.toLowerCase() === 'location' ? location : null) }, body: { cancel: async () => {} } };
    });
    const provider = new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => 'key123', downloadDir });
    try {
      const result = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
      assert.equal(result.failure.kind, 'DOWNLOAD_FAILURE', label);
      assert.match(result.failure.cause, /redirect to an unapproved host/, label);
      assert.ok(!fetched.includes(location), `${label}: redirect target must never be fetched`);
    } finally { cleanupDir(downloadDir); }
  }
});

test('PIXABAY-DOWNLOAD-001: a redirect staying on an allowed Pixabay host is followed (per-hop validated)', async () => {
  const downloadDir = freshDownloadDir();
  const fetched = [];
  const fetchImpl = markTestTransport(async (url) => {
    fetched.push(String(url));
    if (String(url).startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    if (String(url).includes('/get/')) {
      return { ok: false, status: 302, headers: { get: (h) => (h.toLowerCase() === 'location' ? 'https://cdn.pixabay.com/photo/final.jpg' : null) }, body: { cancel: async () => {} } };
    }
    return binaryResponse(200, Buffer.from('redirected-bytes'));
  });
  const provider = new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => 'key123', downloadDir });
  try {
    const result = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(result.assetType, 'image');
    assert.deepEqual(fetched.slice(1), [SAMPLE_IMAGE_HIT.largeImageURL, 'https://cdn.pixabay.com/photo/final.jpg']);
  } finally { cleanupDir(downloadDir); }
});

test('default key provider: a whitespace-only PIXABAY_API_KEY is treated as missing (MISSING_API_KEY), no network call', async () => {
  const saved = process.env.PIXABAY_API_KEY;
  let fetchCalls = 0;
  const fetchImpl = async () => { fetchCalls++; throw new Error('should not be called'); };
  try {
    process.env.PIXABAY_API_KEY = ' \r\n';
    const provider = new PixabayAssetSourceProvider({ fetchImpl: markTestTransport(fetchImpl) });
    const result = await provider.acquireVisualAsset({ query: 'server room', assetTypes: ['image'] });
    assert.equal(result.failure.kind, 'MISSING_API_KEY');
    assert.equal(fetchCalls, 0);
  } finally {
    if (saved === undefined) delete process.env.PIXABAY_API_KEY;
    else process.env.PIXABAY_API_KEY = saved;
  }
});

function streamResponse(chunks, { status = 200, headers = {}, onCancel } = {}) {
  let i = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (i >= chunks.length) { controller.close(); return; }
      controller.enqueue(chunks[i++]);
    },
    cancel() { onCancel?.(); },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (h) => headers[h.toLowerCase()] ?? null },
    body,
  };
}

test('PIXABAY-DOWNLOAD-001: oversized streamed body without Content-Length is rejected mid-stream and cancelled', async () => {
  const downloadDir = freshDownloadDir();
  let cancelled = false;
  const fetchImpl = markTestTransport(async (url) => {
    if (String(url).startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    return streamResponse([new Uint8Array(600), new Uint8Array(600), new Uint8Array(600)], { onCancel: () => { cancelled = true; } });
  });
  const provider = new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => 'key123', downloadDir, maxDownloadBytes: 1024 });
  try {
    const result = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(result.failure.kind, 'DOWNLOAD_FAILURE');
    assert.match(result.failure.cause, /exceeds the size ceiling/);
    assert.equal(cancelled, true, 'stream must be cancelled as soon as the ceiling is exceeded');
    assert.equal((fs.existsSync(downloadDir) ? fs.readdirSync(downloadDir) : []).length, 0, 'no partial file may remain');
  } finally { cleanupDir(downloadDir); }
});

test('PIXABAY-DOWNLOAD-001: misleading Content-Length does not bypass the streamed ceiling', async () => {
  const downloadDir = freshDownloadDir();
  const fetchImpl = markTestTransport(async (url) => {
    if (String(url).startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    return streamResponse([new Uint8Array(900), new Uint8Array(900)], { headers: { 'content-length': '10' } });
  });
  const provider = new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => 'key123', downloadDir, maxDownloadBytes: 1024 });
  try {
    const result = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(result.failure.kind, 'DOWNLOAD_FAILURE');
    assert.match(result.failure.cause, /exceeds the size ceiling/);
  } finally { cleanupDir(downloadDir); }
});

test('PIXABAY-DOWNLOAD-001: a body exactly at the ceiling succeeds; one byte over fails', async () => {
  const exactDir = freshDownloadDir();
  const exactBytes = Buffer.alloc(1024, 0x61);
  const exactFetch = markTestTransport(async (url) => {
    if (String(url).startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    return streamResponse([new Uint8Array(exactBytes)]);
  });
  const exactProvider = new PixabayAssetSourceProvider({ fetchImpl: exactFetch, apiKeyProvider: () => 'key123', downloadDir: exactDir, maxDownloadBytes: 1024 });
  try {
    const ok = await exactProvider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(ok.assetType, 'image');
    assert.equal(fs.statSync(ok.location).size, 1024);
    assert.equal(ok.checksum, crypto.createHash('sha256').update(exactBytes).digest('hex'));
  } finally { cleanupDir(exactDir); }

  const overDir = freshDownloadDir();
  const overFetch = markTestTransport(async (url) => {
    if (String(url).startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    return streamResponse([new Uint8Array(1025)]);
  });
  const overProvider = new PixabayAssetSourceProvider({ fetchImpl: overFetch, apiKeyProvider: () => 'key123', downloadDir: overDir, maxDownloadBytes: 1024 });
  try {
    const over = await overProvider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(over.failure.kind, 'DOWNLOAD_FAILURE');
  } finally { cleanupDir(overDir); }
});

test('PIXABAY-DOWNLOAD-001: timeout before headers and during body both fail closed with no file left', async () => {
  // AbortSignal.timeout's timer alone does not hold the event loop open
  // against a never-settling stub promise; keep-alive timers (cleared in
  // finally) keep the loop alive until the abort fires (same pattern as
  // the Pexels timeout test).
  const keepAlive = setTimeout(() => {}, 5000);
  const headerDir = freshDownloadDir();
  const hangingFetch = markTestTransport((url, init) => {
    if (String(url).startsWith('https://pixabay.com/api/?')) {
      return Promise.resolve(jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] }));
    }
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
  });
  const headerProvider = new PixabayAssetSourceProvider({ fetchImpl: hangingFetch, apiKeyProvider: () => 'key123', downloadDir: headerDir, downloadTimeoutMs: 25 });
  try {
    const t0 = Date.now();
    const result = await headerProvider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(result.failure.kind, 'DOWNLOAD_FAILURE');
    assert.ok(Date.now() - t0 < 5000, 'timeout must bound the wait');
    assert.equal((fs.existsSync(headerDir) ? fs.readdirSync(headerDir) : []).length, 0);
  } finally { cleanupDir(headerDir); }

  const bodyDir = freshDownloadDir();
  const stallingFetch = markTestTransport(async (url, init) => {
    if (String(url).startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        init.signal.addEventListener('abort', () => { try { controller.error(init.signal.reason); } catch { /* closed */ } });
      },
    });
    return { ok: true, status: 200, headers: { get: () => null }, body };
  });
  const bodyProvider = new PixabayAssetSourceProvider({ fetchImpl: stallingFetch, apiKeyProvider: () => 'key123', downloadDir: bodyDir, downloadTimeoutMs: 25 });
  try {
    const result = await bodyProvider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(result.failure.kind, 'DOWNLOAD_FAILURE');
    assert.equal((fs.existsSync(bodyDir) ? fs.readdirSync(bodyDir) : []).length, 0);
  } finally { cleanupDir(bodyDir); clearTimeout(keepAlive); }
});

test('PIXABAY-DOWNLOAD-001: unbranded custom transport fails closed at search (no silent fallback, nothing fetched)', async () => {
  const downloadDir = freshDownloadDir();
  const fetched = [];
  const rawFetch = async (url) => {
    fetched.push(String(url));
    if (String(url).startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
    }
    return binaryResponse(200, Buffer.from('must-not-be-fetched'));
  };
  const provider = new PixabayAssetSourceProvider({ fetchImpl: rawFetch, apiKeyProvider: () => 'key123', downloadDir });
  try {
    const result = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(result.failure.kind, 'NETWORK_FAILURE');
    assert.match(result.failure.cause, /search transport refused/);
    assert.deepEqual(fetched, [], 'an unbranded transport must never be called at all');
  } finally { cleanupDir(downloadDir); }
});

test('PIXABAY-DOWNLOAD-001: per-hit isolation — a hostile first hit does not block a screened legit second hit', async () => {
  const downloadDir = freshDownloadDir();
  const fetchImpl = markTestTransport(async (url) => {
    if (String(url).startsWith('https://pixabay.com/api/?')) {
      return jsonResponse(200, {
        total: 2, totalHits: 2,
        hits: [
          { ...SAMPLE_IMAGE_HIT, id: 1, largeImageURL: 'http://169.254.169.254/latest/meta-data/', webformatURL: 'http://127.0.0.1/x.jpg' },
          { ...SAMPLE_IMAGE_HIT, id: 2, largeImageURL: 'https://cdn.pixabay.com/photo/good.jpg' },
        ],
      });
    }
    return binaryResponse(200, Buffer.from('good-bytes'));
  });
  const provider = new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => 'key123', downloadDir });
  try {
    const result = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'], screenHit: () => ({ accept: true }) });
    assert.equal(result.assetType, 'image');
    assert.match(result.provenanceNotes, /pixabayId=2/);
  } finally { cleanupDir(downloadDir); }
});

// ---- R-A2: search request hardening (pinned, manual, bounded, timed out) ----
test('R-A2 search: redirect on search is manual and surfaces as BAD_REQUEST, never followed', async () => {
  const inits = [];
  const fetchImpl = markTestTransport(async (url, init) => {
    inits.push(init);
    return { ok: false, status: 302, headers: { get: (h) => (h.toLowerCase() === 'location' ? 'http://127.0.0.1:9/secret' : null) }, text: async () => 'redirect-body', json: async () => ({}) };
  });
  const provider = new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => 'key123' });
  const result = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
  assert.equal(result.failure.kind, 'BAD_REQUEST');
  assert.equal(inits.length, 1, 'exactly one search request, never a follow');
  assert.equal(inits[0].redirect, 'manual');
});

test('R-A2 search: DNS rebinding (mixed public/private resolution) is refused by the pinned transport before dialling', async () => {
  const pinned = createPinnedTransport({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
  });
  const provider = new PixabayAssetSourceProvider({ fetchImpl: pinned, apiKeyProvider: () => 'key123' });
  const result = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
  assert.equal(result.failure.kind, 'NETWORK_FAILURE');
  assert.match(result.failure.cause, /private address/i);
});

test('R-A2 search: timeout before headers and oversized/misleading-Length JSON fail closed; exactly-at-limit parses', async () => {
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    const hanging = markTestTransport((url, init) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(init.signal.reason));
    }));
    const p1 = new PixabayAssetSourceProvider({ fetchImpl: hanging, apiKeyProvider: () => 'key123', searchTimeoutMs: 25 });
    const t0 = Date.now();
    const r1 = await p1.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(r1.failure.kind, 'NETWORK_FAILURE');
    assert.ok(Date.now() - t0 < 5000);

    let cancelled = false;
    const oversized = markTestTransport(async () => streamResponse(
      [new Uint8Array(600), new Uint8Array(600), new Uint8Array(600)],
      { headers: { 'content-length': '10' }, onCancel: () => { cancelled = true; } },
    ));
    const p2 = new PixabayAssetSourceProvider({ fetchImpl: oversized, apiKeyProvider: () => 'key123', maxSearchBytes: 1024 });
    const r2 = await p2.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(r2.failure.kind, 'MALFORMED_RESPONSE');
    assert.match(r2.failure.cause, /exceeds 1024 byte limit/);
    assert.equal(cancelled, true);

    const base = JSON.stringify({ total: 0, totalHits: 0, hits: [] });
    const padded = new TextEncoder().encode(base + ' '.repeat(1024 - base.length));
    assert.equal(padded.length, 1024);
    const exact = markTestTransport(async () => streamResponse([padded]));
    const p3 = new PixabayAssetSourceProvider({ fetchImpl: exact, apiKeyProvider: () => 'key123', maxSearchBytes: 1024 });
    const r3 = await p3.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
    assert.equal(r3.failure.kind, 'EMPTY_RESULT');
  } finally { clearTimeout(keepAlive); }
});

test('R-A2 search: interrupted JSON stream is MALFORMED_RESPONSE; error bodies are bounded excerpts', async () => {
  const broken = markTestTransport(async () => ({
    ok: true, status: 200, headers: { get: () => null },
    body: new ReadableStream({
      pull(c) { c.enqueue(new TextEncoder().encode('{"hits":[')); c.error(new Error('stream broke')); },
    }),
  }));
  const p1 = new PixabayAssetSourceProvider({ fetchImpl: broken, apiKeyProvider: () => 'key123' });
  const r1 = await p1.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
  assert.equal(r1.failure.kind, 'MALFORMED_RESPONSE');

  const hugeError = markTestTransport(async () => streamResponse([new TextEncoder().encode('E'.repeat(5000))], { status: 500 }));
  const p2 = new PixabayAssetSourceProvider({ fetchImpl: hugeError, apiKeyProvider: () => 'key123' });
  const r2 = await p2.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
  assert.equal(r2.failure.kind, 'PROVIDER_SERVER_FAILURE');
  assert.ok((r2.failure.providerMessage ?? '').length <= 200);
});

test('PIXABAY-DOWNLOAD-001: real loopback socket is never contacted for a rejected download URL', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => { hits++; res.end('secret'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const downloadDir = freshDownloadDir();
    // Real global fetch (production default): validation must refuse before any dial.
    const provider = new PixabayAssetSourceProvider({ apiKeyProvider: () => 'key123', downloadDir });
    const r = await provider._downloadAsset(`http://127.0.0.1:${port}/latest/meta-data/`, 'image');
    assert.match(r.failure ?? '', /not an allowed Pixabay HTTPS host/);
    assert.equal(hits, 0, 'loopback server must never receive a connection');
    cleanupDir(downloadDir);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---- §4 streaming-to-file failure matrix (Pixabay) ----
test('stream-to-file: open failure is DOWNLOAD_FAILURE with no file left; partial write and rename failures clean the temp file', async () => {
  const mkProvider = (fsImpl) => {
    const downloadDir = freshDownloadDir();
    const fetchImpl = markTestTransport(async (url) => {
      if (String(url).startsWith('https://pixabay.com/api/?')) {
        return jsonResponse(200, { total: 1, totalHits: 1, hits: [SAMPLE_IMAGE_HIT] });
      }
      return streamResponse([new Uint8Array(100), new Uint8Array(100), new Uint8Array(100)]);
    });
    return { provider: new PixabayAssetSourceProvider({ fetchImpl, apiKeyProvider: () => 'key123', downloadDir, fsImpl }), downloadDir };
  };
  const dirFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

  { // open failure (ENOSPC seam)
    const { provider, downloadDir } = mkProvider({ ...fs, openSync: () => { throw new Error('ENOSPC'); } });
    try {
      const r = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
      assert.equal(r.failure.kind, 'DOWNLOAD_FAILURE');
      assert.match(r.failure.cause, /could not be written to disk/);
      assert.deepEqual(dirFiles(downloadDir), []);
    } finally { cleanupDir(downloadDir); }
  }
  { // partial write failure on second chunk
    let writes = 0;
    const fsImpl = {
      ...fs,
      writeSync: (fd, buf, ...rest) => { writes++; if (writes === 2) throw new Error('ENOSPC'); return fs.writeSync(fd, buf, ...rest); },
    };
    const { provider, downloadDir } = mkProvider(fsImpl);
    try {
      const r = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
      assert.equal(r.failure.kind, 'DOWNLOAD_FAILURE');
      assert.deepEqual(dirFiles(downloadDir), [], 'temp file must be removed, no partial asset promoted');
    } finally { cleanupDir(downloadDir); }
  }
  { // rename failure
    const fsImpl = { ...fs, renameSync: () => { throw new Error('EXDEV'); } };
    const { provider, downloadDir } = mkProvider(fsImpl);
    try {
      const r = await provider.acquireVisualAsset({ query: 'flowers', assetTypes: ['image'] });
      assert.equal(r.failure.kind, 'DOWNLOAD_FAILURE');
      assert.match(r.failure.cause, /could not be written to disk/);
      assert.deepEqual(dirFiles(downloadDir), [], 'temp file must be removed when promotion fails');
    } finally { cleanupDir(downloadDir); }
  }
});