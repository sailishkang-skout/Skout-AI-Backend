-- PAPI-094 (OPS-5): the caller's country (ISO 3166-1 alpha-2) per public API request, so the abuse
-- dashboard can flag keys used from many countries. Set by the website edge (Vercel's geo lookup) and
-- passed through Caddy only with the edge secret. Additive and nullable; partitions inherit it.
ALTER TABLE "api_request_log" ADD COLUMN IF NOT EXISTS "country" text;
