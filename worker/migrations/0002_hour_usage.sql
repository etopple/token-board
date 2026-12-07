-- Telemetry tokens per person, UTC hour and tool, so the board can count
-- Pacific-time days, weeks and months. Rows older than 70 days are deleted by the cron.
CREATE TABLE IF NOT EXISTS hour_usage (
  handle TEXT NOT NULL,
  hour   INTEGER NOT NULL,           -- unix hours (UTC)
  tool   TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  PRIMARY KEY (handle, hour, tool)
);
CREATE INDEX IF NOT EXISTS hour_usage_hour ON hour_usage (hour);
