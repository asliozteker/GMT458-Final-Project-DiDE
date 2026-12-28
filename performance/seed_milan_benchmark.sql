-- Reproducible benchmark dataset setup for Milan (45,947 buildings, 67,262 roads, 2,000 events)
ALTER TABLE public.buildings ADD COLUMN IF NOT EXISTS event_type integer;
ALTER TABLE public.roads ADD COLUMN IF NOT EXISTS event_type integer;

INSERT INTO public.event_type (
  event_type_name, event_type_name_translations, active, "public_",
  is_point, is_line, is_polygon, layer_table, attribute_column,
  created_by_name, created_by_role_name
)
SELECT 'Milan Buildings', 'Milan Buildings', true, true, false, false, true, 'buildings', 'fclass', 'system', 'supervisor'
WHERE NOT EXISTS (SELECT 1 FROM public.event_type WHERE layer_table = 'buildings');

INSERT INTO public.event_type (
  event_type_name, event_type_name_translations, active, "public_",
  is_point, is_line, is_polygon, layer_table, attribute_column,
  created_by_name, created_by_role_name
)
SELECT 'Milan Roads', 'Milan Roads', true, true, false, true, false, 'roads', 'fclass', 'system', 'supervisor'
WHERE NOT EXISTS (SELECT 1 FROM public.event_type WHERE layer_table = 'roads');

UPDATE public.buildings
   SET event_type = (SELECT event_type_id FROM public.event_type WHERE layer_table = 'buildings' LIMIT 1)
 WHERE event_type IS NULL;

UPDATE public.roads
   SET event_type = (SELECT event_type_id FROM public.event_type WHERE layer_table = 'roads' LIMIT 1)
 WHERE event_type IS NULL;

-- Seed 2,000 deterministic public Milan field events for realistic load benchmarking
INSERT INTO public.event (
  latitude, longitude, event_type, description, geom,
  created_by_name, created_by_role_name, created_by_id,
  active, photo_urls, video_urls, num_agrees, last_agreed_date
)
SELECT
  45.430 + ((g * 7919) % 7000) / 100000.0 AS lat,
  9.130 + ((g * 6271) % 12000) / 100000.0 AS lng,
  (SELECT event_type_id FROM public.event_type WHERE is_point = true AND "public_" = true ORDER BY event_type_id OFFSET (g % 2) LIMIT 1),
  'Milan environmental field observation #' || g || ' - spatial benchmark record',
  ST_SetSRID(ST_MakePoint(9.130 + ((g * 6271) % 12000) / 100000.0, 45.430 + ((g * 7919) % 7000) / 100000.0), 4326),
  'hu', 'user', 1, true, '[]', '[]', (g % 5), now() - ((g % 30) || ' days')::interval
FROM generate_series(1, 2000) AS g
WHERE (SELECT count(*) FROM public.event) < 2000;

CREATE INDEX IF NOT EXISTS buildings_event_type_idx ON public.buildings (event_type);
CREATE INDEX IF NOT EXISTS roads_event_type_idx ON public.roads (event_type);

ANALYZE public.buildings;
ANALYZE public.roads;
ANALYZE public.event;
ANALYZE public.event_type;

SELECT 'events' AS layer, count(*) FROM public.event
UNION ALL
SELECT 'buildings (published)', count(*) FROM public.buildings WHERE event_type IS NOT NULL
UNION ALL
SELECT 'roads (published)', count(*) FROM public.roads WHERE event_type IS NOT NULL;
