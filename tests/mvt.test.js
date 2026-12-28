'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { TileCache } = require('../src/tiles/tileCache');
const {
  createMvtRouter,
  validateTileCoords,
  simplifyToleranceForZoom,
  MVT_CONTENT_TYPE
} = require('../src/tiles/mvtService');

test('validateTileCoords validates Web Mercator z/x/y bounds', () => {
  assert.deepEqual(validateTileCoords('12', '2152', '1465'), { z: 12, x: 2152, y: 1465 });
  assert.ok(validateTileCoords('-1', '0', '0').error);
  assert.ok(validateTileCoords('25', '0', '0').error);
  assert.ok(validateTileCoords('2', '4', '1').error); // max coord at z=2 is 3
  assert.ok(validateTileCoords('12', 'abc', '0').error);
});

test('simplifyToleranceForZoom reduces tolerance as zoom increases and returns 0 at z>=15', () => {
  assert.ok(simplifyToleranceForZoom(8, 4326) > simplifyToleranceForZoom(12, 4326));
  assert.ok(simplifyToleranceForZoom(12, 4326) > simplifyToleranceForZoom(14, 4326));
  assert.equal(simplifyToleranceForZoom(15, 4326), 0);
  assert.equal(simplifyToleranceForZoom(18, 3857), 0);
});

test('TileCache enforces layer-scoped invalidation and tracks hit/miss stats', async () => {
  const tc = new TileCache({ maxEntries: 10, ttlMs: 10000 });
  const fakeTile = Buffer.from('mvt-binary-payload-'.repeat(20));

  await tc.set('pub:events:12/2152/1465:t=all', fakeTile);
  await tc.set('pub:buildings:12/2152/1465:all=0', fakeTile);

  assert.ok(tc.get('pub:events:12/2152/1465:t=all'));
  const removed = tc.invalidateLayer('events');
  assert.equal(removed, 1);
  assert.equal(tc.get('pub:events:12/2152/1465:t=all'), null);
  assert.ok(tc.get('pub:buildings:12/2152/1465:all=0'));
});

test('MVT router enforces authorization, SQL-safe identifiers, caching, ETag 304, and 204 empty tiles', async () => {
  const fakeMvt = Buffer.from('FAKE_MVT_PROTOBUF_BYTES_'.repeat(10));
  let dbCalls = 0;

  const mockPool = {
    async query(sql, params) {
      if (sql.includes('FROM public.geometry_columns')) {
        return {
          rows: [
            { table_name: 'buildings', geom_column: 'geom', type: 'MULTIPOLYGON', srid: 4326 },
            { table_name: 'internal_secret_layer', geom_column: 'geom', type: 'POLYGON', srid: 4326 }
          ]
        };
      }
      if (sql.includes('FROM information_schema.columns')) {
        const tbl = params && params[0];
        if (tbl === 'buildings') {
          return { rows: [{ column_name: 'ogc_fid' }, { column_name: 'name' }, { column_name: 'event_type' }] };
        }
        return { rows: [{ column_name: 'ogc_fid' }, { column_name: 'secret_note' }] };
      }
      dbCalls++;
      // Return empty tile for x === 0 to test 204 No Content
      if (params && params[1] === 0) {
        return { rows: [{ mvt: Buffer.alloc(0) }] };
      }
      return { rows: [{ mvt: fakeMvt }] };
    }
  };

  const assertSafeIdent = (name) => {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(String(name || ''))) {
      const err = new Error('invalid_ident');
      err.statusCode = 400;
      throw err;
    }
    return String(name);
  };

  const requireAuth = (req, res, next) => {
    if (req.headers.authorization === 'Bearer valid-token') {
      req.user = { id: 1, role: 'supervisor', username: 'sup' };
      return next();
    }
    return res.status(401).json({ error: 'unauthorized' });
  };

  const tileCache = new TileCache({ maxEntries: 50, ttlMs: 60000 });
  const app = express();
  app.use(createMvtRouter({
    pool: mockPool,
    assertSafeIdent,
    publicGoodBadWhere: () => 'o."public_" = TRUE',
    requireAuth,
    tileCache,
    polygonTable: 'h3_milan'
  }));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const request = (urlPath, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });

  try {
    // 1. Catalog endpoint
    const cat = await request('/api/tiles/layers');
    assert.equal(cat.status, 200);
    const catJson = JSON.parse(cat.body.toString('utf8'));
    assert.equal(catJson.ok, true);
    assert.ok(catJson.layers.some((l) => l.id === 'events'));
    assert.ok(catJson.layers.some((l) => l.id === 'buildings'));

    // 2. Public events MVT: MISS then HIT then 304 ETag
    const t1 = await request('/api/public/tiles/events/12/2152/1465.mvt');
    assert.equal(t1.status, 200);
    assert.equal(t1.headers['content-type'], MVT_CONTENT_TYPE);
    assert.equal(t1.headers['x-tile-cache'], 'MISS');
    assert.equal(dbCalls, 1);

    const t2 = await request('/api/public/tiles/events/12/2152/1465.mvt');
    assert.equal(t2.status, 200);
    assert.equal(t2.headers['x-tile-cache'], 'HIT');
    assert.equal(dbCalls, 1); // served from cache, no DB hit

    const t3 = await request('/api/public/tiles/events/12/2152/1465.mvt', { 'If-None-Match': t1.headers.etag });
    assert.equal(t3.status, 304);

    // 3. nocache=1 bypasses cache for JMeter Cold Cache benchmarking
    const tBypass = await request('/api/public/tiles/events/12/2152/1465.mvt?nocache=1');
    assert.equal(tBypass.status, 200);
    assert.equal(tBypass.headers['x-tile-cache'], 'BYPASS');
    assert.equal(dbCalls, 2);

    // 4. Empty tile returns 204 No Content
    const emptyRes = await request('/api/public/tiles/events/12/0/1465.mvt');
    assert.equal(emptyRes.status, 204);

    // 5. Unpublished PostGIS table (no event_type column) is blocked with 403 on public route
    const privAttempt = await request('/api/public/tiles/internal_secret_layer/12/2152/1465.mvt');
    assert.equal(privAttempt.status, 403);

    // 6. SQL injection attempt rejected with 400
    const sqli = await request('/api/public/tiles/buildings;DROP%20TABLE%20event/12/2152/1465.mvt');
    assert.equal(sqli.status, 400);

    // 7. Authenticated tile route requires auth token
    const unauth = await request('/api/tiles/buildings/12/2152/1465.mvt');
    assert.equal(unauth.status, 401);
    const authOk = await request('/api/tiles/buildings/12/2152/1465.mvt', { Authorization: 'Bearer valid-token' });
    assert.equal(authOk.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
