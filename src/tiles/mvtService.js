'use strict';

const express = require('express');
const { acceptsGzip } = require('../perf/asyncGzip');

/**
 * PostGIS-native Mapbox Vector Tile (MVT) service using ST_TileEnvelope,
 * ST_AsMVTGeom, and ST_AsMVT.
 *
 * Key design choices:
 *  - Transforms the EPSG:3857 tile envelope into the layer's native SRID (default
 *    EPSG:4326) so the spatial filter (&& / ST_Intersects) leverages existing
 *    PostGIS GiST indexes without scanning the full table.
 *  - Applies zoom-dependent ST_SimplifyPreserveTopology for line/polygon layers
 *    so lower zoom levels transfer compact tiles while street zooms stay crisp.
 *  - Preserves DiDE's role-based visibility rules: /api/public/tiles/* only serves
 *    public active records (zero user PII), while /api/tiles/* requires auth.
 */

const RESERVED_TABLES = new Set([
  'users',
  'agrees',
  'newsletter',
  'companies',
  'orders',
  'dide_boundary',
  'event',
  'event_type',
  'spatial_ref_sys'
]);

const MAX_ZOOM = 22;
const MVT_CONTENT_TYPE = 'application/vnd.mapbox-vector-tile';

function validateTileCoords(zRaw, xRaw, yRaw) {
  const z = Number(zRaw);
  const x = Number(xRaw);
  const y = Number(yRaw);
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y)) {
    return { error: 'Tile coordinates z, x, y must be integers.' };
  }
  if (z < 0 || z > MAX_ZOOM) {
    return { error: `Zoom level z must be between 0 and ${MAX_ZOOM}.` };
  }
  const maxCoord = Math.pow(2, z) - 1;
  if (x < 0 || x > maxCoord || y < 0 || y > maxCoord) {
    return { error: `Tile x and y must be between 0 and ${maxCoord} for z=${z}.` };
  }
  return { z, x, y };
}

/**
 * Zoom-dependent simplification tolerance in degrees (for EPSG:4326) or meters (for EPSG:3857).
 * At zoom >= 15, returns 0 (full original geometry fidelity).
 */
function simplifyToleranceForZoom(z, srid = 4326) {
  if (z >= 15) return 0;
  if (srid === 3857) {
    // Web Mercator resolution in meters/pixel ~ 156543 / 2^z
    return Math.round((156543 / Math.pow(2, z)) * 0.5 * 100) / 100;
  }
  // Approximate degree tolerance matching ~0.5px at mid-latitudes
  if (z <= 8) return 0.002;
  if (z <= 10) return 0.0006;
  if (z <= 12) return 0.00015;
  if (z <= 14) return 0.00004;
  return 0;
}

function activeNonExpiredPredicateSql(eventAlias = 'o', typeAlias = 'l') {
  return `
    COALESCE(${eventAlias}.active, true) = true
    AND NOT (
      COALESCE(${typeAlias}.time_dependent, false) = true
      AND ${typeAlias}.valid_time IS NOT NULL
      AND ${typeAlias}.valid_time > 0
      AND COALESCE(${eventAlias}.last_agreed_date, ${eventAlias}.created_at) IS NOT NULL
      AND (COALESCE(${eventAlias}.last_agreed_date, ${eventAlias}.created_at) + (${typeAlias}.valid_time * interval '1 day')) <= now()
    )
  `;
}

function sendTileEntry(req, res, entry, cacheStatus, queryMs) {
  res.setHeader('ETag', entry.etag);
  res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('X-Tile-Cache', cacheStatus);
  res.setHeader('X-Query-Time-Ms', Number(queryMs).toFixed(2));

  if (req.headers['if-none-match'] === entry.etag) {
    return res.status(304).end();
  }

  if (entry.empty) {
    return res.status(204).end();
  }

  res.setHeader('Content-Type', MVT_CONTENT_TYPE);
  if (entry.gz && acceptsGzip(req)) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', String(entry.gz.length));
    return res.end(entry.gz);
  }

  res.setHeader('Content-Length', String(entry.raw.length));
  return res.end(entry.raw);
}

function createMvtRouter(deps) {
  const {
    pool,
    assertSafeIdent,
    publicGoodBadWhere,
    requireAuth,
    tileCache,
    polygonTable
  } = deps;

  const router = express.Router();

  // Short-lived metadata cache for geometry_columns lookups (avoids catalog query per tile)
  let geomCatalogCache = { at: 0, byName: new Map(), list: [] };
  const CATALOG_TTL_MS = 15 * 1000;

  async function getGeomCatalog(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && geomCatalogCache.list.length > 0 && now - geomCatalogCache.at < CATALOG_TTL_MS) {
      return geomCatalogCache;
    }

    const q = `
      SELECT f_table_name AS table_name,
             f_geometry_column AS geom_column,
             type,
             COALESCE(NULLIF(srid, 0), 4326) AS srid
        FROM public.geometry_columns
       WHERE f_table_schema = 'public'
       ORDER BY f_table_name
    `;
    const { rows } = await pool.query(q);
    const byName = new Map();
    const list = [];

    for (const r of rows) {
      const name = String(r.table_name || '');
      if (!name || RESERVED_TABLES.has(name.toLowerCase())) continue;
      const t = String(r.type || '').toUpperCase();
      const geomType =
        t.includes('LINE') ? 'line' :
        t.includes('POLYGON') ? 'polygon' :
        t.includes('POINT') ? 'point' : 'other';
      if (geomType === 'other') continue;

      // Inspect safe non-geometry attribute columns once per catalog refresh
      const colRes = await pool.query(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = $1
            AND column_name <> $2
          ORDER BY ordinal_position`,
        [name, r.geom_column || 'geom']
      );

      const safeCols = [];
      let hasEventTypeCol = false;
      for (const c of colRes.rows) {
        const cn = String(c.column_name || '');
        if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(cn)) {
          if (cn === 'event_type') hasEventTypeCol = true;
          // Limit MVT feature attributes to compact set (keep tile payloads lean)
          if (safeCols.length < 12) safeCols.push(cn);
        }
      }

      const item = {
        table: name,
        geomColumn: r.geom_column || 'geom',
        geomType,
        srid: Number(r.srid) || 4326,
        hasEventTypeCol,
        attrCols: safeCols
      };
      byName.set(name.toLowerCase(), item);
      list.push(item);
    }

    geomCatalogCache = { at: now, byName, list };
    return geomCatalogCache;
  }

  async function queryEventsMvt({ z, x, y, isPublic, eventTypeId }) {
    const wherePublic = isPublic ? `AND COALESCE(l.active, true) = true AND (${publicGoodBadWhere().replace(/\bo\./g, 'l.')})` : '';
    const params = [z, x, y];
    let typeFilter = '';
    if (eventTypeId != null) {
      params.push(eventTypeId);
      typeFilter = `AND o.event_type = $${params.length}`;
    }

    const q = `
      WITH bounds AS (
        SELECT ST_TileEnvelope($1, $2, $3) AS geom_3857,
               ST_Transform(ST_TileEnvelope($1, $2, $3), 4326) AS geom_4326
      ),
      mvtgeom AS (
        SELECT
          o.event_id,
          o.event_type AS event_type_id,
          l.event_type_name,
          COALESCE(o.num_agrees, 0) AS num_agrees,
          o.created_at,
          ST_AsMVTGeom(
            ST_Transform(o.geom, 3857),
            bounds.geom_3857,
            4096,
            64,
            true
          ) AS geom
        FROM public.event o
        LEFT JOIN public.event_type l ON l.event_type_id = o.event_type
        CROSS JOIN bounds
        WHERE o.geom IS NOT NULL
          AND ${activeNonExpiredPredicateSql('o', 'l')}
          ${wherePublic}
          ${typeFilter}
          AND o.geom && bounds.geom_4326
          AND ST_Intersects(o.geom, bounds.geom_4326)
      )
      SELECT ST_AsMVT(mvtgeom.*, 'events', 4096, 'geom') AS mvt
      FROM mvtgeom
      WHERE geom IS NOT NULL
    `;

    const { rows } = await pool.query(q, params);
    return (rows[0] && rows[0].mvt) || Buffer.alloc(0);
  }

  async function queryTableMvt({ meta, z, x, y, isPublic, includeAll }) {
    const table = assertSafeIdent(meta.table, 'table');
    const gc = assertSafeIdent(meta.geomColumn, 'column');
    const srid = meta.srid || 4326;
    const tol = meta.geomType === 'point' ? 0 : simplifyToleranceForZoom(z, srid);

    // Ensure event_type is included in MVT properties when available so Leaflet styling & popups match
    const propCols = [...meta.attrCols];
    if (meta.hasEventTypeCol && !propCols.includes('event_type')) {
      propCols.unshift('event_type');
    }
    const propSelect = propCols.length
      ? propCols.map((c) => `t."${assertSafeIdent(c, 'column')}"`).join(', ') + ','
      : '';

    const envNativeExpr = srid === 3857
      ? 'ST_TileEnvelope($1, $2, $3)'
      : `ST_Transform(ST_TileEnvelope($1, $2, $3), ${srid})`;

    const geomTo3857Expr = srid === 3857
      ? (tol > 0 ? `ST_SimplifyPreserveTopology(t."${gc}", $4::double precision)` : `t."${gc}"`)
      : (tol > 0
          ? `ST_Transform(ST_SimplifyPreserveTopology(t."${gc}", $4::double precision), 3857)`
          : `ST_Transform(t."${gc}", 3857)`);

    let joinSql = '';
    let visibilityWhere = '';
    if (meta.hasEventTypeCol && !includeAll) {
      if (isPublic) {
        joinSql = `JOIN public.event_type o ON o.event_type_id = t.event_type`;
        visibilityWhere = `AND t.event_type IS NOT NULL AND o.active = TRUE AND (${publicGoodBadWhere()})`;
      } else {
        visibilityWhere = `AND t.event_type IS NOT NULL`;
      }
    }

    const q = `
      WITH bounds AS (
        SELECT ST_TileEnvelope($1, $2, $3) AS geom_3857,
               ${envNativeExpr} AS geom_native
      ),
      mvtgeom AS (
        SELECT
          ${propSelect}
          ST_AsMVTGeom(
            ${geomTo3857Expr},
            bounds.geom_3857,
            4096,
            64,
            true
          ) AS geom
        FROM public."${table}" t
        ${joinSql}
        CROSS JOIN bounds
        WHERE t."${gc}" IS NOT NULL
          ${visibilityWhere}
          AND t."${gc}" && bounds.geom_native
          AND ST_Intersects(t."${gc}", bounds.geom_native)
      )
      SELECT ST_AsMVT(mvtgeom.*, $5, 4096, 'geom') AS mvt
      FROM mvtgeom
      WHERE geom IS NOT NULL
    `;

    const params = tol > 0 ? [z, x, y, tol, table] : [z, x, y, 0, table];
    // Keep $4 referenced only when tol > 0; rebuild cleanly when tol === 0
    const finalSql = tol > 0
      ? q
      : q.replace(/\$5/g, '$4');
    const finalParams = tol > 0 ? params : [z, x, y, table];

    const { rows } = await pool.query(finalSql, finalParams);
    return (rows[0] && rows[0].mvt) || Buffer.alloc(0);
  }

  async function handleTileRequest(req, res, isPublic) {
    const started = process.hrtime.bigint();
    try {
      const layerParam = String(req.params.layer || '').trim();
      const coords = validateTileCoords(req.params.z, req.params.x, req.params.y);
      if (coords.error) {
        return res.status(400).json({ error: 'invalid_tile_coords', message: coords.error });
      }

      const nocache = String(req.query.nocache || '') === '1' || String(req.query.nocache || '').toLowerCase() === 'true';
      const layerLower = layerParam.toLowerCase();

      if (layerLower === 'events') {
        const eventTypeRaw = req.query.event_type;
        let eventTypeId = null;
        if (eventTypeRaw != null && String(eventTypeRaw).trim() !== '') {
          const parsed = parseInt(String(eventTypeRaw), 10);
          if (!Number.isInteger(parsed)) {
            return res.status(400).json({ error: 'invalid_event_type', message: 'event_type must be an integer.' });
          }
          eventTypeId = parsed;
        }

        const cacheKey = `${isPublic ? 'pub' : 'auth'}:events:${coords.z}/${coords.x}/${coords.y}:t=${eventTypeId ?? 'all'}`;
        if (!nocache) {
          const cached = tileCache.get(cacheKey);
          if (cached) {
            tileCache.recordHit();
            const ms = Number(process.hrtime.bigint() - started) / 1e6;
            return sendTileEntry(req, res, cached, 'HIT', ms);
          }
        }

        const buf = await queryEventsMvt({ ...coords, isPublic, eventTypeId });
        const ms = Number(process.hrtime.bigint() - started) / 1e6;

        if (nocache) {
          tileCache.recordBypass();
          const entry = {
            raw: buf,
            gz: null,
            empty: buf.length === 0,
            etag: buf.length === 0 ? '"mvt-empty"' : `"mvt-nocache-${buf.length}"`
          };
          return sendTileEntry(req, res, entry, 'BYPASS', ms);
        }

        tileCache.recordMiss();
        const entry = await tileCache.set(cacheKey, buf, 60 * 1000);
        return sendTileEntry(req, res, entry, 'MISS', ms);
      }

      // Dynamic PostGIS table layer (e.g., buildings, roads, aggregation layer)
      const safeName = assertSafeIdent(layerParam, 'layer');
      const catalog = await getGeomCatalog();
      const meta = catalog.byName.get(safeName.toLowerCase());
      if (!meta) {
        return res.status(404).json({ error: 'layer_not_found', message: `Vector tile layer "${safeName}" not found.` });
      }

      const isConfiguredPoly = Boolean(polygonTable && meta.table.toLowerCase() === String(polygonTable).toLowerCase());
      if (isPublic && !meta.hasEventTypeCol && !isConfiguredPoly) {
        return res.status(403).json({ error: 'layer_not_public', message: `Layer "${meta.table}" is not published for public access.` });
      }

      const includeAll = !isPublic && String(req.query.all || '') === '1';
      const cacheKey = `${isPublic ? 'pub' : 'auth'}:${meta.table.toLowerCase()}:${coords.z}/${coords.x}/${coords.y}:all=${includeAll ? 1 : 0}`;

      if (!nocache) {
        const cached = tileCache.get(cacheKey);
        if (cached) {
          tileCache.recordHit();
          const ms = Number(process.hrtime.bigint() - started) / 1e6;
          return sendTileEntry(req, res, cached, 'HIT', ms);
        }
      }

      const buf = await queryTableMvt({ meta, ...coords, isPublic, includeAll });
      const ms = Number(process.hrtime.bigint() - started) / 1e6;

      if (nocache) {
        tileCache.recordBypass();
        const entry = {
          raw: buf,
          gz: null,
          empty: buf.length === 0,
          etag: buf.length === 0 ? '"mvt-empty"' : `"mvt-nocache-${buf.length}"`
        };
        return sendTileEntry(req, res, entry, 'BYPASS', ms);
      }

      tileCache.recordMiss();
      const entry = await tileCache.set(cacheKey, buf);
      return sendTileEntry(req, res, entry, 'MISS', ms);
    } catch (err) {
      if (err && err.statusCode === 400) {
        return res.status(400).json({ error: err.message });
      }
      console.error('[MVT] Tile generation error:', err.message);
      return res.status(500).json({ error: 'mvt_error', message: 'Failed to generate vector tile.' });
    }
  }

  // Layer catalog & metadata endpoint
  router.get('/api/tiles/layers', async (_req, res) => {
    try {
      const catalog = await getGeomCatalog();
      const layers = [
        {
          id: 'events',
          geomType: 'point',
          srid: 4326,
          minzoom: 0,
          maxzoom: 22,
          publicTileUrl: '/api/public/tiles/events/{z}/{x}/{y}.mvt',
          authTileUrl: '/api/tiles/events/{z}/{x}/{y}.mvt'
        },
        ...catalog.list.map((m) => ({
          id: m.table,
          geomType: m.geomType,
          srid: m.srid,
          minzoom: 0,
          maxzoom: 22,
          publicTileUrl: `/api/public/tiles/${encodeURIComponent(m.table)}/{z}/{x}/{y}.mvt`,
          authTileUrl: `/api/tiles/${encodeURIComponent(m.table)}/{z}/{x}/{y}.mvt`
        }))
      ];
      return res.json({
        ok: true,
        format: MVT_CONTENT_TYPE,
        layers,
        cache: tileCache.stats()
      });
    } catch (err) {
      console.error('[MVT] layers catalog error:', err.message);
      return res.status(500).json({ error: 'mvt_catalog_error' });
    }
  });

  // Public (citizen) vector tile endpoint — enforces DiDE public visibility rules
  router.get('/api/public/tiles/:layer/:z/:x/:y.mvt', (req, res) => handleTileRequest(req, res, true));

  // Authenticated (expert / supervisor) vector tile endpoint
  router.get('/api/tiles/:layer/:z/:x/:y.mvt', requireAuth, (req, res) => handleTileRequest(req, res, false));

  // Expose helper to flush catalog when admin adds/deletes layers
  router.invalidateCatalog = () => {
    geomCatalogCache = { at: 0, byName: new Map(), list: [] };
  };

  return router;
}

module.exports = {
  createMvtRouter,
  validateTileCoords,
  simplifyToleranceForZoom,
  activeNonExpiredPredicateSql,
  MVT_CONTENT_TYPE
};
