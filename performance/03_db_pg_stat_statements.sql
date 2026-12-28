-- ============================================================================
-- DiDE PostGIS Query Profiling & Index Verification (pg_stat_statements)
-- Run against the Docker PostGIS database during/after Apache JMeter tests.
-- ============================================================================

-- 1. Verify active spatial & composite indexes on public.event and existing layers
SELECT tablename, indexname, indexdef
  FROM pg_indexes
 WHERE schemaname = 'public'
   AND tablename IN ('event', 'event_type', 'buildings', 'roads')
 ORDER BY tablename, indexname;

-- 2. Verify ST_DWithin(geom::geography, ...) uses functional GiST index (event_geom_geog_gix)
EXPLAIN (ANALYZE, BUFFERS)
SELECT o.event_id,
       ROUND(ST_Distance(o.geom::geography, ST_SetSRID(ST_MakePoint(9.1900, 45.4642), 4326)::geography)::numeric, 1) AS distance_m
  FROM public.event o
 WHERE COALESCE(o.active, true) = true
   AND o.geom IS NOT NULL
   AND ST_DWithin(o.geom::geography, ST_SetSRID(ST_MakePoint(9.1900, 45.4642), 4326)::geography, 250)
 ORDER BY o.created_at DESC
 LIMIT 200;

-- 3. Verify PostGIS ST_AsMVT tile query hits EPSG:4326 GiST index on public.buildings
EXPLAIN (ANALYZE, BUFFERS)
WITH bounds AS (
  SELECT ST_TileEnvelope(14, 8610, 5862) AS geom_3857,
         ST_Transform(ST_TileEnvelope(14, 8610, 5862), 4326) AS geom_4326
),
mvtgeom AS (
  SELECT t.ogc_fid, t.name, t.fclass, t.event_type,
         ST_AsMVTGeom(
           ST_Transform(ST_SimplifyPreserveTopology(t.geom, 0.00004), 3857),
           bounds.geom_3857, 4096, 64, true
         ) AS geom
    FROM public.buildings t
    JOIN public.event_type o ON o.event_type_id = t.event_type
   CROSS JOIN bounds
   WHERE t.geom IS NOT NULL
     AND t.event_type IS NOT NULL
     AND o.active = TRUE
     AND o."public_" = TRUE
     AND t.geom && bounds.geom_4326
     AND ST_Intersects(t.geom, bounds.geom_4326)
)
SELECT ST_AsMVT(mvtgeom.*, 'buildings', 4096, 'geom') AS mvt
  FROM mvtgeom
 WHERE geom IS NOT NULL;

-- 4. Top PostGIS queries recorded by pg_stat_statements during JMeter load tests
SELECT calls,
       ROUND(mean_exec_time::numeric, 2) AS mean_ms,
       ROUND(max_exec_time::numeric, 2) AS max_ms,
       ROUND(total_exec_time::numeric, 1) AS total_ms,
       rows,
       LEFT(regexp_replace(query, '\s+', ' ', 'g'), 110) AS query_snippet
  FROM pg_stat_statements
 WHERE query NOT ILIKE '%pg_stat_statements%'
 ORDER BY total_exec_time DESC
 LIMIT 15;
