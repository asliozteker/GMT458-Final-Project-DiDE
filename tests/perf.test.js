'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const http = require('http');
const express = require('express');
const { ResponseCache, parseBboxParam } = require('../src/perf/responseCache');
const { createAsyncGzipMiddleware } = require('../src/perf/asyncGzip');

test('parseBboxParam validates WGS84 bounding boxes and rejects malformed inputs', () => {
  assert.equal(parseBboxParam(''), null);
  assert.equal(parseBboxParam(null), null);

  const valid = parseBboxParam('9.10,45.40,9.25,45.52');
  assert.deepEqual(valid, { minLng: 9.1, minLat: 45.4, maxLng: 9.25, maxLat: 45.52 });

  assert.ok(parseBboxParam('9.25,45.40,9.10,45.52').error);
  assert.ok(parseBboxParam('200,45.4,9.25,45.5').error);
  assert.ok(parseBboxParam('9.1,45.4,abc').error);
});

test('ResponseCache supports LRU eviction, pre-gzipped ETag storage, and prefix invalidation', async () => {
  const cache = new ResponseCache({ maxEntries: 2, ttlMs: 5000 });
  const bigPayload = { items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'spatial-event-record' })) };

  const e1 = await cache.setJson('events:pub:all', bigPayload);
  assert.equal(e1.cached, true);
  assert.ok(Buffer.isBuffer(e1.gz));
  assert.ok(e1.gz.length < e1.raw.length);

  await cache.setJson('events:pub:bbox1', { ok: true });
  await cache.setJson('other:key', { ok: true });
  // maxEntries=2 evicted oldest ('events:pub:all')
  assert.equal(cache.get('events:pub:all'), null);
  assert.ok(cache.get('events:pub:bbox1'));

  const removed = cache.invalidateByPrefix('events:');
  assert.equal(removed, 1);
  assert.equal(cache.get('events:pub:bbox1'), null);
  assert.ok(cache.get('other:key'));
});

test('createAsyncGzipMiddleware asynchronously compresses large JSON payloads only', async () => {
  const app = express();
  app.use(createAsyncGzipMiddleware({ threshold: 512, level: 4 }));
  app.get('/small', (_req, res) => res.json({ ok: true }));
  app.get('/large', (_req, res) => res.json({ data: 'x'.repeat(3000) }));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    const fetchRaw = (urlPath) => new Promise((resolve, reject) => {
      http.get(
        { host: '127.0.0.1', port, path: urlPath, headers: { 'Accept-Encoding': 'gzip' } },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
        }
      ).on('error', reject);
    });

    const small = await fetchRaw('/small');
    assert.equal(small.headers['content-encoding'], undefined);
    assert.deepEqual(JSON.parse(small.body.toString('utf8')), { ok: true });

    const large = await fetchRaw('/large');
    assert.equal(large.headers['content-encoding'], 'gzip');
    const decoded = JSON.parse(zlib.gunzipSync(large.body).toString('utf8'));
    assert.equal(decoded.data.length, 3000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
