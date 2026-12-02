-- The pipe_serving build stamp. Every serving_* view cross-joins this one row,
-- so all serving tables built in one pipeline update carry the same
-- source_version / built_at. current_timestamp()
-- is fixed per query, and this view is computed once per update.
-- (A job pipeline_task `parameters` value does not reach the pipeline's
-- ${...} configuration, so the job run id can't be used here.)

CREATE OR REFRESH MATERIALIZED VIEW serving_build
COMMENT 'One row: the pipe_serving build that produced the current serving tables.'
AS
SELECT
  CAST(unix_millis(current_timestamp()) AS STRING) AS source_version,
  current_timestamp()                              AS built_at;
