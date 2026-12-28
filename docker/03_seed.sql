-- Idempotent seed so fresh Docker Compose instances are immediately testable
INSERT INTO public.event_type (
  event_type_name,
  event_type_name_translations,
  active,
  "public_",
  is_point,
  created_by_name,
  created_by_role_name
)
SELECT
  'Environmental Issue',
  'Environmental Issue',
  true,
  true,
  true,
  'system',
  'supervisor'
WHERE NOT EXISTS (
  SELECT 1 FROM public.event_type WHERE LOWER(event_type_name) = 'environmental issue'
);

INSERT INTO public.event_type (
  event_type_name,
  event_type_name_translations,
  active,
  "public_",
  is_point,
  created_by_name,
  created_by_role_name
)
SELECT
  'Waste Accumulation',
  'Waste Accumulation',
  true,
  true,
  true,
  'system',
  'supervisor'
WHERE NOT EXISTS (
  SELECT 1 FROM public.event_type WHERE LOWER(event_type_name) = 'waste accumulation'
);
