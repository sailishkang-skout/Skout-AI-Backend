-- PAPI-012 fix: creating or dropping an api_request_log partition could deadlock with deleting a workspace or API key.
-- A partition carries the log's foreign keys, so CREATE TABLE ... PARTITION OF and DROP TABLE lock "workspaces"
-- and "api_keys" after the log. A cascading delete locks them in the other order: "workspaces" or "api_keys" first,
-- then the log's partitions. Seen in CI as "deadlock detected" from the maintenance job.
-- Both functions now lock "workspaces" and "api_keys" first, and only when a partition is about to be created or
-- dropped (about once a month), for the length of that statement. Writes to those two tables wait for it; reads and
-- inserts into the log don't.
-- migration-safety: additive. Replaces two functions with the same signatures and results. The only DROP TABLE is the
-- one in api_request_log_drop_partitions_before(), unchanged: it drops api_request_log month partitions older than
-- 90 days when the maintenance job calls it, and never touches any other table.

CREATE OR REPLACE FUNCTION "api_request_log_ensure_partitions"(p_from timestamptz, p_months_ahead integer)
RETURNS integer AS $$
DECLARE
  m timestamp;
  created integer := 0;
  part text;
  locked boolean := false;
BEGIN
  FOR i IN 0..p_months_ahead LOOP
    m := date_trunc('month', p_from AT TIME ZONE 'UTC') + make_interval(months => i);
    part := format('api_request_log_y%sm%s', to_char(m, 'YYYY'), to_char(m, 'MM'));
    IF to_regclass(format('%I', part)) IS NULL THEN
      IF NOT locked THEN
        LOCK TABLE "workspaces", "api_keys" IN SHARE ROW EXCLUSIVE MODE;
        locked := true;
      END IF;
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS %I PARTITION OF "api_request_log" FOR VALUES FROM (%L) TO (%L)',
        part,
        to_char(m, 'YYYY-MM-DD') || ' 00:00:00+00',
        to_char(m + interval '1 month', 'YYYY-MM-DD') || ' 00:00:00+00'
      );
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION "api_request_log_drop_partitions_before"(p_cutoff timestamptz)
RETURNS SETOF text AS $$
DECLARE
  r record;
  m timestamp;
  locked boolean := false;
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'api_request_log'::regclass
      AND c.relname ~ '^api_request_log_y[0-9]{4}m[0-9]{2}$'
    ORDER BY c.relname
  LOOP
    m := to_timestamp(substring(r.relname FROM 'y([0-9]{4})m') || substring(r.relname FROM 'm([0-9]{2})$') || '01', 'YYYYMMDD')::timestamp;
    IF ((m + interval '1 month') AT TIME ZONE 'UTC') <= p_cutoff THEN
      IF NOT locked THEN
        LOCK TABLE "workspaces", "api_keys" IN SHARE ROW EXCLUSIVE MODE;
        locked := true;
      END IF;
      EXECUTE format('DROP TABLE %I', r.relname);
      RETURN NEXT r.relname;
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;
