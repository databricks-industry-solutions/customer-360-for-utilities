-- Date dimension: from 1 Jan of the earlier of (four years before as_of_date,
-- the start of the history_months window) through 31 Dec two years after
-- as_of_date. Sources dated outside that range (e.g. a longer legacy CIS
-- history) need the bounds widened, or their date_key FKs have no dim_date row.

CREATE OR REFRESH MATERIALIZED VIEW dim_date (
  date_key     INT NOT NULL PRIMARY KEY RELY,
  date_value   DATE,
  year         INT,
  quarter      INT,
  month        INT,
  day_of_month INT,
  day_of_week  INT,
  day_name     STRING,
  month_name   STRING,
  week_of_year INT,
  is_weekend   BOOLEAN,
  season       STRING,
  tou_day_type STRING,
  _ingested_at TIMESTAMP
)
COMMENT 'One row per calendar day, from four years before the as-of date through two years after.'
AS

WITH date_seq AS (
  SELECT EXPLODE(SEQUENCE(
    LEAST(MAKE_DATE(YEAR(DATE'${as_of_date}') - 4, 1, 1),
          TRUNC(ADD_MONTHS(DATE'${as_of_date}', -CAST('${history_months}' AS INT)), 'YEAR')),
    MAKE_DATE(YEAR(DATE'${as_of_date}') + 2, 12, 31),
    INTERVAL 1 DAY)) AS d
)

SELECT
  CAST(DATE_FORMAT(d, 'yyyyMMdd') AS INT)         AS date_key,
  d                                                AS date_value,
  YEAR(d)                                          AS year,
  QUARTER(d)                                       AS quarter,
  MONTH(d)                                         AS month,
  DAY(d)                                           AS day_of_month,
  DAYOFWEEK(d)                                     AS day_of_week,
  DATE_FORMAT(d, 'EEEE')                           AS day_name,
  DATE_FORMAT(d, 'MMMM')                           AS month_name,
  WEEKOFYEAR(d)                                    AS week_of_year,
  CASE WHEN DAYOFWEEK(d) IN (1, 7) THEN true ELSE false END AS is_weekend,
  -- Heating / cooling season buckets (climate zone 5A, Michigan).
  CASE
    WHEN MONTH(d) IN (12, 1, 2)        THEN 'winter'
    WHEN MONTH(d) IN (3, 4, 5)         THEN 'spring'
    WHEN MONTH(d) IN (6, 7, 8)         THEN 'summer'
    ELSE                                    'fall'
  END                                              AS season,
  -- TOU bucket for the EV-TOU rate (M-F 14:00-19:00 peak; weekends all off-peak).
  CASE WHEN DAYOFWEEK(d) BETWEEN 2 AND 6 THEN 'weekday' ELSE 'weekend' END AS tou_day_type,
  current_timestamp() AS _ingested_at
FROM date_seq;
