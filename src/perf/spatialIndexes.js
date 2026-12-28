'use strict';

/**
 * Ensures critical PostgreSQL B-Tree and PostGIS GiST spatial indexes exist.
 *
 * Key optimizations addressed:
 *  1. Functional GiST index on (geom::geography) so ST_DWithin(o.geom::geography, ...)
 *     in /api/nearby/records uses an Index Scan instead of a Sequential Scan.
 *  2. Partial composite index on active events (event_type, event_id DESC) for
 *     /api/events_all, /api/grid/stats-all, and MVT event tile queries.
 *  3. Composite index on (created_by_id, created_at DESC) for submit-interval checks
 *     and /api/me/posts.
 *  4. Automatic GiST index check across all existing PostGIS line/polygon tables
 *     (e.g., buildings, roads) so ST_TileEnvelope() MVT queries stay fast.
 */

async function ensurePerformanceIndexes(pool, options = {}) {
  const { listGeomTables, assertSafeIdent } = options;
  const created = [];

  const staticStatements = [
    {
      name: 'event_geom_gix',
      sql: `CREATE INDEX IF NOT EXISTS event_geom_gix ON public.event USING GIST (geom)`
    },
    {
      name: 'event_geom_geog_gix',
      sql: `CREATE INDEX IF NOT EXISTS event_geom_geog_gix ON public.event USING GIST ((geom::geography)) WHERE geom IS NOT NULL`
    },
    {
      name: 'event_active_type_id_idx',
      sql: `CREATE INDEX IF NOT EXISTS event_active_type_id_idx ON public.event (event_type, event_id DESC) WHERE COALESCE(active, true) = true`
    },
    {
      name: 'event_created_by_created_at_idx',
      sql: `CREATE INDEX IF NOT EXISTS event_created_by_created_at_idx ON public.event (created_by_id, created_at DESC, event_id DESC)`
    },
    {
      name: 'event_type_active_public_idx',
      sql: `CREATE INDEX IF NOT EXISTS event_type_active_public_idx ON public.event_type (event_type_id) WHERE COALESCE(active, true) = true`
    }
  ];

  for (const stmt of staticStatements) {
    try {
      await pool.query(stmt.sql);
      created.push(stmt.name);
    } catch (err) {
      console.warn(`[PERF-IDX] Could not create ${stmt.name}:`, err.message);
    }
  }

  // Ensure every registered PostGIS geometry table has a GiST index on its geometry column
  if (typeof listGeomTables === 'function' && typeof assertSafeIdent === 'function') {
    try {
      const geomTables = await listGeomTables();
      for (const gt of geomTables) {
        try {
          const tbl = assertSafeIdent(gt.table, 'table');
          const gc = assertSafeIdent(gt.geomColumn || 'geom', 'column');
          const exists = await pool.query(
            `SELECT 1 FROM pg_indexes
              WHERE schemaname = 'public'
                AND lower(tablename) = lower($1)
                AND indexdef ILIKE '%USING gist%'
              LIMIT 1`,
            [tbl]
          );
          if (exists.rowCount === 0) {
            const idxName = `${tbl}_${gc}_gix`.slice(0, 63);
            await pool.query(`CREATE INDEX IF NOT EXISTS "${idxName}" ON public."${tbl}" USING GIST ("${gc}")`);
            created.push(idxName);
          }
          await pool.query(`ANALYZE public."${tbl}"`);
        } catch (tblErr) {
          console.warn(`[PERF-IDX] Spatial index check skipped for ${gt.table}:`, tblErr.message);
        }
      }
    } catch (err) {
      console.warn('[PERF-IDX] Could not enumerate geometry tables:', err.message);
    }
  }

  try {
    await pool.query('ANALYZE public.event');
    await pool.query('ANALYZE public.event_type');
  } catch (err) {
    console.warn('[PERF-IDX] ANALYZE warning:', err.message);
  }

  return created;
}

module.exports = {
  ensurePerformanceIndexes
};
